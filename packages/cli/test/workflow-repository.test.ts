import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { buildContextPayload } from "@physgo/subagents";
import { readSavedState } from "@physgo/workflow";
import { createRuntimeHost } from "../src/host.ts";
import { openProductSession } from "../src/session-lifecycle.ts";
import { materialSource, prepareReview, prepareSave, saveAllowed, stateWork } from "../src/state-work.ts";
import { createSubagentProcessHost } from "../src/subagent-host.ts";
import { makeFixture, optionalFeatures, snapshotTree } from "./fixtures/workflow-terminal.ts";

const section = (key: string, title: string) => `### ${key} ${title}
**大目标**：refine mesh
**小目标（验证点）**：
- vary step
**工作路径**：work/
**方法指引**：finite difference
**完成标准**：
- C1: compare errors
`;
const text =
	"# Phase 01\n> primary_type: derivation (+ subtypes: computation)\n## Plans\n" +
	section("1-1", "First test") +
	section("01-02", "Second test");
const save = {
	op: "save",
	payload: { phaseId: "01", planId: "01-02", entry: "Coarse grid failed, test h=1/32 next." },
};
async function setup(t: TestContext, mode: "local" | "read" = "local", tools?: string[]) {
	const fx = makeFixture(t);
	renameSync(fx.projectRoot, join(fx.cwd, "other"));
	const base = join(fx.cwd, "PhysGo");
	const phase = join(base, "phases", "01-demo");
	mkdirSync(phase, { recursive: true });
	const context = join(base, "CONTEXT.md"),
		plan = join(phase, "01-PLAN.md"),
		status = join(phase, ".physgo-status.json"),
		state = join(base, "state.json");
	writeFileSync(
		state,
		JSON.stringify({
			_version: 1,
			project_reference: { project_name: "Ising model" },
			project_contract: {},
			position: { current_phase: "01", current_plan: "01-02", status: "Paused", progress_percent: 12 },
			intermediate_results: [{ id: "R1", description: "coarse mesh" }],
			open_questions: [],
			decisions: [],
			convention_lock: { natural_units: "c=1" },
			pending_todos: [],
			continuation: { handoff: { stopped_at: "refine step", resume_file: "handoff.md" } },
		}),
	);
	writeFileSync(join(base, "PROJECT.md"), "# Ising model\n\n- mode: standard\n");
	writeFileSync(
		context,
		"# 项目工作上下文（CONTEXT）\n\n## 总览\nSpin model\n\n## Phase 01\n### 01-01\n- first\n\n## Phase 02\n### 02-01\n- other\n",
	);
	writeFileSync(
		join(phase, ".physgo-phase.json"),
		JSON.stringify({
			schema_version: 1,
			primary_type: "derivation",
			subtypes: ["computation"],
			phase_id: "p-964ad2df",
		}),
	);
	writeFileSync(
		status,
		JSON.stringify({
			schema_version: 1,
			session: { revision: 4, dirty: true, last_saved_revision: 2 },
			plans: { "1-2": { assessment: { status: "partial", stale: true }, acceptance: { accepted_by_user: false } } },
			phase_acceptance: { accepted_by_user: false },
		}),
	);
	writeFileSync(plan, text);
	const trace: string[] = [];
	const summaries: string[] = [];
	let onDecision = () => true;
	const open = async () => {
		const host = await createRuntimeHost({
			...fx.hostOptions,
			...optionalFeatures,
			workflow: mode,
			combined: mode === "local",
			productTools: true,
			...(tools ? { toolFilter: { tools } } : {}),
			approvalPort: {
				async requestApproval(r) {
					trace.push("grant");
					return { requestId: r.requestId, status: "approved" };
				},
			},
			decisionPort: {
				async request(r) {
					trace.push(r.body ?? "");
					summaries.push(r.reviewSummary ?? "");
					return { requestId: r.requestId, action: onDecision() ? "approve" : "deny" };
				},
			},
		});
		t.after(() => host.dispose());
		return host;
	};
	const host = await open();
	const exec = host.runtime.executeTool.bind(host.runtime);
	return {
		...fx,
		base,
		phase,
		context,
		plan,
		status,
		state,
		host,
		exec,
		open,
		trace,
		summaries,
		decision(fn: () => boolean) {
			onDecision = fn;
		},
	};
}

const stateMirror = [
	"# Project State",
	"",
	"## Current Position",
	"**Current Phase:** 01",
	"**Current Phase Name:** none",
	"**Total Phases:** none",
	"**Current Plan:** 01-02",
	"**Total Plans in Phase:** none",
	"**Status:** Paused",
	"**Last Activity:** none",
	"**Last Activity Description:** none",
	"",
	"## Intermediate Results",
	"",
	"## Decisions",
	"",
	"## Open Questions",
	"- handwritten",
	"- old question",
	"",
	"## Pending Todos",
	"",
].join("\n");
async function existingSave(t: TestContext) {
	const f = await setup(t);
	const data = JSON.parse(readFileSync(f.state, "utf8"));
	data.state_schema_version = 2;
	data.intermediate_results = [];
	data.open_questions = ["old question"];
	data.continuation = { schema_version: 1, handoff: { resume_file: null, stopped_at: null, recorded_at: null } };
	writeFileSync(f.state, `${JSON.stringify(data, null, 2)}\n`);
	const mirror = join(f.base, "STATE.md");
	writeFileSync(mirror, stateMirror);
	planningStatus(f);
	const view = async () =>
		JSON.parse(JSON.stringify((await f.exec("workflow_read", { op: "save_plan" })).details)).result;
	const info = await view();
	assert.partialDeepStrictEqual(info.preconditions, {
		stateValid: true,
		stateDiverged: false,
		phaseRevision: 4,
		dirty: true,
	});
	const preconditions = { phaseRevision: 4, dirty: true, stateDigest: info.preconditions.stateDigest };
	const context = {
		entries: [
			{ phase: "01", plan: "01-02", entry: "First observation" },
			{ phase: "01", plan: "01-01", entry: "Second observation" },
		],
		overview: "当前焦点：mesh",
	};
	const state = {
		pendingTodos: ["try again"],
		openQuestions: ["κ stable?"],
		recordSession: { stoppedAt: "compare mesh", resumeFile: "PhysGo/CONTEXT.md" },
	};
	const savePlan = { phase: "01", focusPlan: "01-02", preconditions, state, context, clearDirty: true };
	const apply = (input: object) => f.exec("workflow_apply", { op: "save_content", savePlan: input });
	return { ...f, view, mirror, apply, savePlan };
}
for (const layout of ["native", "repository"] as const)
	test("Saved State merge preserves scope and reopens verified " + layout + " receipts", async (t) => {
		const repo = layout === "repository" ? await existingSave(t) : undefined;
		const fx = repo ?? makeFixture(t);
		const { agentDir } = fx.hostOptions;
		if (!repo) {
			const file = join(fx.projectRoot, "state", "state.json");
			const data = JSON.parse(readFileSync(file, "utf8"));
			data.focus = { nodeId: "01" };
			writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
		}
		const snapshots = snapshotTree(fx.cwd);
		const initial = readSavedState(fx.cwd);
		assert.equal(initial.status, "ready", initial.message);
		assert.equal(initial.layout, layout);
		assert.equal(
			initial.entries.some((e) => e.section === "understanding"),
			false,
		);
		assert.deepEqual(snapshotTree(fx.cwd), snapshots);
		const makeWork = (message: string) => {
			const manager = openProductSession({ agentDir, cwd: fx.cwd }).manager;
			const work = stateWork(agentDir, manager);
			manager.appendMessage({ role: "user", content: message, timestamp: Date.now() });
			work.observe();
			return work;
		};
		makeWork("A: mesh error 0.05 m");
		makeWork("B: finite mesh only");
		const work = makeWork("C: compare h=1/16");
		work.refresh();
		assert.equal(work.count, 3, work.warning);
		const plan = work.begin(work.pending);
		const { id, selection, baseVersion } = plan;
		const summaries: string[] = [];
		let allow = false;
		const branch = openProductSession({ agentDir, cwd: fx.cwd }).manager;
		if (repo) branch.appendMessage({ role: "user", content: "Unrelated branch request", timestamp: Date.now() });
		const host = await createRuntimeHost({
			...fx.hostOptions,
			...optionalFeatures,
			workflow: "local",
			combined: true,
			productTools: true,
			stateWork: work,
			...(repo ? { session: { sessionManager: branch } } : {}),
			approvalPort: {
				async requestApproval(r) {
					return { requestId: r.requestId, status: "approved" };
				},
			},
			decisionPort: {
				async request(r) {
					summaries.push(r.reviewSummary ?? "");
					return { requestId: r.requestId, action: allow ? "approve" : "deny" };
				},
			},
		});
		t.after(() => host.dispose());
		const exec = host.runtime.executeTool.bind(host.runtime);
		const changes: object[] = [
			{
				section: "results",
				phase: "01",
				id: "R2",
				selected: true,
				reason: "Retain the mesh estimate",
				text: "h=1/16: 0.05 m",
				status: "supported",
				refs: ["analysis/mesh.txt", "analysis/mesh.txt"],
			},
			{
				section: "results",
				phase: "01",
				id: "R3",
				text: "Second estimate",
				selected: true,
				refs: ["analysis/mesh.txt"],
				reason: "Comparison",
			},
			{ section: "results", phase: "01", id: "R4", text: "Queue note" },
			{
				section: "questions",
				text: "Does the limiting error vanish?",
				refs: [
					repo ? "PhysGo/phases/01-demo/01-DISCUSSION.md#DISC-2026-12-30-01" : "phases/01-energy/01-02-DISCUSS.md",
				],
			},
			{ section: "questions", text: "Are the units matched?", refs: ["discussion:units"] },
			{
				section: "todos",
				text: "Test the 1/32 mesh",
				refs: [
					"phases/01-energy/01-02-PLAN.md",
					"phases/01-energy/01-02-PLAN.md#method",
					"phases/01-energy/01-04-DISCUSS.md",
				],
			},
			{ section: "negative", text: "1/8 is outside tolerance", refs: ["analysis/coarse.txt"] },
			{
				section: "decisions",
				phase: "01",
				...(!repo ? { id: "D1" } : {}),
				text: "Use the finer mesh",
				refs: ["user:mesh-choice"],
			},
			{ section: "understanding", text: "Finite mesh only", refs: ["draft.tex#limitations"] },
			{
				section: "understanding",
				phase: "01",
				text: "Check units before extrapolation",
				refs: ["analysis/units.txt"],
			},
		];
		if (repo)
			changes.push({
				section: "questions",
				id: initial.entries.find((e) => e.section === "questions")!.id,
				text: "old question",
				status: "resolved",
				reason: "Checked raw error",
			});
		const merge = { id, selection, baseVersion, summary: "Mesh refinement", changes };
		const closeRequest = {
			op: "save_content",
			savePlan: { phase: "01", preconditions: repo?.savePlan.preconditions, close: [{ plan: "01-02" }] },
		};
		assert.ok(saveAllowed(work, closeRequest, false));
		const save = () =>
			exec(
				"workflow_apply",
				repo
					? { op: "save_content", savePlan: { phase: "01", preconditions: repo.savePlan.preconditions, merge } }
					: { op: "save", payload: { merge } },
			);
		assert.ok((await save()).isError, "Do not save an unread selection");
		for (const range of plan.ranges) {
			const page = await exec("workflow_read", {
				op: "save_work_snapshot",
				source: materialSource(plan, range.session),
			});
			assert.ok(!page.isError, JSON.stringify(page.details));
			assert.partialDeepStrictEqual(page.details, { ok: true, result: { next: null, untrusted: true } });
		}
		const selectedChange = changes[1]!;
		for (const missing of [{ reason: undefined }, { refs: [] }]) {
			changes[1] = { ...selectedChange, ...missing };
			const seen = summaries.length;
			assert.ok((await save()).isError, "Missing selection source or reason");
			assert.equal(summaries.length, seen);
		}
		changes[1] = selectedChange;
		if (repo) {
			const clear = await exec("workflow_apply", {
				op: "save_content",
				savePlan: { phase: "01", preconditions: repo.savePlan.preconditions, merge, clearDirty: true },
			});
			assert.match(JSON.stringify(clear.details), /T6_INCOMPLETE/);
		}
		assert.ok((await save()).isError);
		assert.match(summaries.at(-1) ?? "", /Select result.*Retain the mesh estimate.*analysis\/mesh\.txt/);
		assert.match(summaries.at(-1) ?? "", /Mesh refinement[\s\S]*0.05 m[\s\S]*Finite mesh only/);
		assert.equal(readSavedState(fx.cwd).version, baseVersion);
		allow = true;
		const result = await save();
		assert.ok(!result.isError, JSON.stringify(result.details).slice(0, 600));
		if (repo) {
			assert.match(summaries.at(-1) ?? "", /仅保存选区/);
			assert.partialDeepStrictEqual(result.details, {
				result: {
					t6: {
						complete: false,
						closureAllowed: false,
						scope: "selection",
						unresolvedCount: 1,
						readback: { ok: true },
					},
				},
			});
		}
		const updated = readSavedState(fx.cwd);
		assert.equal(updated.status, "ready", updated.message);
		assert.partialDeepStrictEqual(result.details, {
			ok: true,
			result: { mergeReceipt: { id, selection, baseVersion, verified: true, version: updated.version } },
		});
		assert.deepEqual(
			updated.mergeReceipt,
			{ id, selection, baseVersion, version: updated.version, verified: true },
			updated.message,
		);
		assert.equal(updated.entries.filter((e) => e.section === "understanding").length, 2);
		assert.equal(updated.entries.find((e) => e.id === (repo ? "R2" : "01:R2"))?.key, true);
		assert.equal(updated.resultSelection, "explicit");
		const meshTodo = updated.entries.find((e) => e.title === "Test the 1/32 mesh")!;
		assert.deepEqual(meshTodo.relatedIds, repo ? undefined : ["01-02"]);
		assert.deepEqual(
			updated.entries.find((e) => e.title === "Does the limiting error vanish?")?.relatedIds,
			repo ? undefined : ["01-02"],
		);
		for (const [scope, ref] of [
			["project", "draft.tex#limitations"],
			["01", "analysis/units.txt"],
		]) {
			const note = updated.entries.find((e) => e.section === "understanding" && e.scope === scope)!;
			assert.deepEqual(JSON.parse(note.detail).refs, [ref]);
		}
		const comparison = updated.entries.find((e) => e.id === (repo ? "R3" : "01:R3"))!;
		assert.equal(repo ? JSON.parse(comparison.detail).verified : comparison.status, repo ? false : "provisional");
		assert.equal(updated.entries.find((e) => e.id === (repo ? "R4" : "01:R4"))?.key, undefined);
		const resumeKeys = async () => {
			const reply = await exec("workflow_read", { op: "resume" });
			assert.ok(!reply.isError, JSON.stringify(reply.details).slice(0, 250));
			const data = JSON.parse(JSON.stringify(reply.details)).result;
			return (repo ? data.selectedResults : data.results.selected).map((r: { id: string }) => r.id);
		};
		assert.deepEqual(await resumeKeys(), repo ? ["R2", "R3"] : ["R1", "R2", "R3"]);
		assert.match(
			readFileSync(repo ? repo.mirror : join(fx.projectRoot, "STATE.md"), "utf8"),
			/Selected Results[\s\S]*h=1\/16/,
		);
		assert.deepEqual(
			updated.entries.filter((e) => e.section === "questions" && !e.historical).map((e) => e.title),
			["Does the limiting error vanish?", "Are the units matched?"],
		);
		assert.match(
			updated.entries.find((e) => e.section === "questions" && !e.historical)!.detail,
			repo ? /DISCUSSION\.md#DISC-2026-12-30-01/ : /01-02-DISCUSS\.md/,
		);
		if (repo) {
			assert.ok(saveAllowed(work, closeRequest, true));
			assert.ok(saveAllowed(work, { ...closeRequest, savePlan: { ...closeRequest.savePlan, state: {} } }, false));
			assert.ok(saveAllowed(work, { ...closeRequest, savePlan: { ...closeRequest.savePlan, phase: "02" } }, false));
			assert.ok(saveAllowed(work, closeRequest, false), "A verified save is not approval to enter acceptance");
			assert.ok(saveAllowed(work, { op: "phase_acceptance", phase: "01" }, false));
			assert.ok(saveAllowed(work, { op: "save_content", savePlan: { ...closeRequest.savePlan, merge } }, false));
		}
		assert.ok((await save()).isError, "Stale base must not replay");
		work.refresh();
		assert.equal(work.count, 0, work.warning);
		assert.equal(work.finish(), true, "Coverage survives the separate decision step");
		const next = makeWork("Withdraw the mesh choice and supersede R2");
		work.refresh();
		const following = work.begin(work.pending);
		const source = materialSource(following, next.session);
		const page = await exec("workflow_read", { op: "save_work_snapshot", source });
		assert.ok(!page.isError, JSON.stringify(page.details));
		const question = updated.entries.find((e) => e.section === "questions" && !e.historical)!;
		const units = updated.entries.find((e) => e.title === "Are the units matched?")!;
		const decision = updated.entries.find((e) => e.section === "decisions")!;
		const withdrawn = {
			id: following.id,
			selection: following.selection,
			baseVersion: following.baseVersion,
			summary: "withdraw mesh decision",
			changes: [
				{
					section: "questions",
					id: question.id,
					text: question.title,
					refs: [
						repo
							? "PhysGo/phases/01-demo/01-DISCUSSION.md#DISC-2026-12-30-02"
							: "phases/01-energy/01-03-DISCUSS.md",
					],
				},
				{
					section: "results",
					phase: "01",
					id: "R3",
					text: "Second estimate",
					selected: false,
					refs: ["user:compare"],
					reason: "No longer primary",
				},
				{
					section: "questions",
					id: units.id,
					text: units.title,
					status: "resolved",
					reason: "Units match in the revised table",
					refs: ["table.tsv"],
				},
				{ section: "negative", text: "1/8 is outside tolerance", refs: ["analysis/mesh.txt"] },
				{
					section: "decisions",
					phase: "01",
					id: decision.id,
					status: "withdrawn",
					text: "Use the finer mesh",
					reason: "Window mismatch",
					refs: ["user:withdraw"],
				},
				{
					section: "results",
					phase: "01",
					id: "R2",
					text: "0.05 m",
					status: "superseded",
					reason: "Window mismatch",
				},
			],
		};
		const revision = repo
			? {
					op: "save_content",
					savePlan: {
						phase: "01",
						preconditions: { ...repo.savePlan.preconditions, stateDigest: updated.version },
						merge: withdrawn,
					},
				}
			: { op: "save", payload: { merge: withdrawn } };
		const firstQuestion = withdrawn.changes[0]!;
		const countBefore = summaries.length;
		Reflect.deleteProperty(firstQuestion, "id");
		assert.ok((await exec("workflow_apply", revision)).isError, "Duplicate question must use the existing ID");
		assert.equal(summaries.length, countBefore);
		firstQuestion.id = question.id;
		if (repo) {
			const markdown = readFileSync(repo.mirror, "utf8");
			const legacy = markdown.replace(/## Selected Results\n[\s\S]*?(?=<!-- wf:understanding:end -->)/, "");
			assert.notEqual(legacy, markdown);
			const edited = legacy.replace("Project · Finite mesh only", "Project · revised independently");
			assert.notEqual(edited, legacy);
			writeFileSync(repo.mirror, edited);
			const before = summaries.length;
			assert.ok((await exec("workflow_apply", revision)).isError, "Do not overwrite changed understanding");
			assert.equal(summaries.length, before);
			assert.equal(readFileSync(repo.mirror, "utf8"), edited);
			writeFileSync(repo.mirror, legacy);
		}
		const response = await exec("workflow_apply", revision);
		assert.ok(!response.isError, JSON.stringify(response.details).slice(0, 600));
		const closed = readSavedState(fx.cwd);
		assert.equal(closed.mergeReceipt?.id, following.id, closed.message);
		const remaining = closed.entries.filter((e) => e.section === "questions" && !e.historical);
		assert.equal(remaining.length, 1);
		assert.deepEqual(remaining[0]!.relatedIds, repo ? undefined : ["01-02", "01-03"]);
		const resolved = closed.entries.find((e) => e.title === units.title && e.historical);
		assert.ok(resolved);
		assert.partialDeepStrictEqual(JSON.parse(resolved.detail), {
			reason: "Units match in the revised table",
			refs: ["discussion:units", "table.tsv"],
		});
		assert.deepEqual(JSON.parse(remaining[0]!.detail).refs, [
			...JSON.parse(question.detail).refs,
			...firstQuestion.refs!,
		]);
		assert.ok(!closed.entries.some((e) => e.section === "decisions" && !e.historical));
		assert.equal(closed.entries.find((e) => e.id === (repo ? "R2" : "01:R2"))?.historical, true);
		assert.deepEqual(
			closed.entries.filter((e) => e.key).map((e) => e.id),
			repo ? [] : ["01:R1"],
		);
		assert.equal(closed.resultSelection, "explicit");
		if (repo) assert.match(readFileSync(repo.mirror, "utf8"), /## Selected Results\n<!-- wf:understanding:end -->/);
		assert.deepEqual(await resumeKeys(), repo ? [] : ["R1"]);
		assert.equal(
			closed.entries.find((e) => e.id === (repo ? "R3" : "01:R3"))?.detail,
			updated.entries.find((e) => e.id === (repo ? "R3" : "01:R3"))?.detail,
		);
		const notes = closed.entries.filter((e) => e.section === "negative" && e.title === "1/8 is outside tolerance");
		assert.equal(notes.length, 1);
		assert.match(notes[0].detail, /analysis\/mesh.txt/);
		assert.deepEqual(JSON.parse(notes[0].detail).refs, ["analysis/coarse.txt", "analysis/mesh.txt"]);
		assert.equal(work.finish(), true);
		work.start("partial");
		work.manager.appendMessage({
			role: "user",
			content: "Fit remains provisional\nServer test\nRevise manuscript",
			timestamp: Date.now(),
		});
		work.finish();
		await prepareSave(
			work,
			'/wf-save-work --only "Fit remains provisional" --exclude "Server test"',
			host,
			new AbortController().signal,
			() => {},
			async () => "Confirm selection",
		);
		const mixed = work.batch!;
		const selected = await exec("workflow_read", {
			op: "save_work_snapshot",
			source: materialSource(mixed, work.session),
		});
		assert.match(JSON.stringify(selected.details), /Fit remains provisional/);
		assert.doesNotMatch(JSON.stringify(selected.details), /Server test|Revise manuscript/);
		const part = {
			id: mixed.id,
			selection: mixed.selection,
			baseVersion: mixed.baseVersion,
			summary: "Fit remains provisional",
			changes: [{ section: "todos", text: "Verify the provisional fit" }],
		};
		const applied = await exec(
			"workflow_apply",
			repo
				? {
						op: "save_content",
						savePlan: {
							phase: "01",
							preconditions: { ...repo.savePlan.preconditions, stateDigest: closed.version },
							merge: part,
						},
					}
				: { op: "save", payload: { merge: part } },
		);
		assert.ok(!applied.isError, JSON.stringify(applied.details).slice(0, 500));
		// Simulate closing after the project receipt and before private coverage advances.
		const restart = stateWork(
			agentDir,
			openProductSession({ agentDir, cwd: fx.cwd, action: "resume", sessionId: work.session }).manager,
		);
		assert.equal(restart.count, 1, restart.warning);
		const rest = restart.begin(restart.current());
		const later = await exec("workflow_read", {
			op: "save_work_snapshot",
			source: materialSource(rest, restart.session),
		});
		assert.match(JSON.stringify(later.details), /Revise manuscript/);
		assert.doesNotMatch(JSON.stringify(later.details), /Server test|Fit remains provisional/);
		restart.finish();
	});
test("State selection respects explicit empty and cross-phase choices, archived rows and recent work", async (t) => {
	const f = makeFixture(t);
	const file = join(f.projectRoot, "state", "state.json");
	const state = JSON.parse(readFileSync(file, "utf8"));
	const node = state.workflow.nodes[0];
	node.results.push(
		{ id: "R2", summary: "Queue note", status: "provisional", refs: [] },
		{ id: "R3", summary: "Obsolete estimate", status: "superseded", refs: [] },
	);
	state.recentActivity.unshift({
		nodeId: "01",
		at: state.updatedAt,
		ref: "01:R2",
		kind: "work",
		summary: "Queue note",
	});
	const check = () => {
		writeFileSync(file, JSON.stringify(state));
		const view = readSavedState(f.cwd);
		assert.equal(view.status, "ready", view.message);
		assert.equal(view.resultSelection, "explicit");
		assert.deepEqual(
			view.entries
				.filter((e) => e.recent)
				.map((e) => e.id)
				.sort(),
			["01:R1", "01:R2"],
		);
		assert.equal(view.entries.filter((e) => e.section === "results").length, 3);
		assert.equal(view.entries.find((e) => e.id === "01:R3")?.historical, true);
		return view.entries.filter((e) => e.key).map((e) => e.id);
	};
	state.focus = { nodeId: "01" };
	assert.deepEqual(check(), ["01:R1"]);
	state.focus = null;
	assert.deepEqual(check(), ["01:R1"]);
	state.currentSynthesis.selectedResults = [];
	assert.deepEqual(check(), []);
	// Synthetic editorial choices are supplied by the reviewer, not inferred from numbers.
	const findings = [
		"Symmetry-point splitting is directional below the resolution limit",
		"Nearest-neighbour gradients amplify the splitting",
		"K > 0 reverses crossover order",
		"The weak layer locks only in the sampled range",
		"The two exponent estimates are conditional on matching windows",
	];
	const refs = ["draft.tex#abstract", "draft.tex#conclusions", "data/scan.tsv"];
	const mixed = "22/24 samples checked, local difference 0.0008; compiled and pushed the draft";
	node.results.push({ id: "R4", summary: mixed, refs, status: "provisional" });
	findings.forEach((summary, i) => {
		const id = "R" + (i + 5);
		node.results.push({ id, summary, refs, status: "provisional" });
		state.currentSynthesis.selectedResults.push({ nodeId: "01", resultId: id });
	});
	state.focus = { nodeId: "01" };
	writeFileSync(file, JSON.stringify(state));
	const paper = readSavedState(f.cwd);
	assert.deepEqual(
		paper.entries.filter((e) => e.key).map((e) => e.title),
		findings,
	);
	assert.ok(paper.entries.some((e) => e.title === mixed && !e.key));
	assert.ok(paper.entries.filter((e) => e.key).every((e) => JSON.parse(e.detail).refs.includes("data/scan.tsv")));
	const old = await setup(t);
	const repo = JSON.parse(readFileSync(old.state, "utf8"));
	repo.intermediate_results.push(
		{ id: "R2", description: "Queue", phase: "01" },
		{ id: "R3", description: "Prior", phase: "02" },
		{ id: "R4", description: "Gone", phase: "01", state: "archived", status: "provisional" },
	);
	repo.decisions = [
		{ entry_id: "D1", summary: "old", state: "archived", status: "active" },
		{ entry_id: "D2", summary: "current" },
	];
	repo.negative_results = [
		{ summary: "limit", phase: "01", refs: ["source"] },
		{ summary: "limit", phase: "01", refs: ["source"] },
		{ summary: "limit", phase: "02", refs: ["other"] },
	];
	const read = () => {
		writeFileSync(old.state, JSON.stringify(repo));
		const snap = readSavedState(old.cwd);
		assert.equal(snap.status, "ready", snap.message);
		assert.deepEqual(
			snap.entries.filter((e) => e.section === "decisions" && !e.historical).map((e) => e.id),
			["D2"],
		);
		assert.deepEqual(
			snap.entries.filter((e) => e.section === "negative").map((e) => e.scope),
			["01", "02"],
		);
		return snap;
	};
	assert.equal(read().resultSelection, "legacy");
	repo.current_synthesis = { selected_results: [], active_decisions: ["D1", "D2"] };
	assert.deepEqual(
		read().entries.filter((e) => e.key),
		[],
	);
	repo.current_synthesis.selected_results = [{ result_id: "R3" }, "R4"];
	assert.deepEqual(
		read()
			.entries.filter((e) => e.key)
			.map((e) => e.id),
		["R3"],
	);
	repo.position.current_phase = "02";
	assert.deepEqual(
		read()
			.entries.filter((e) => e.key)
			.map((e) => e.id),
		["R3"],
	);
	repo.intermediate_results.push(
		{ id: "R5", phase: "02", description: mixed },
		...findings.map((description, i) => ({ id: "R" + (i + 6), phase: "02", description, refs, verified: false })),
	);
	repo.current_synthesis.selected_results = findings.map((_, i) => "R" + (i + 6));
	assert.deepEqual(
		read()
			.entries.filter((e) => e.key)
			.map((e) => e.title),
		findings,
	);
});

test("State layout conflicts, missing data and damaged input do not leak a previous snapshot", (t) => {
	const f = makeFixture(t, false);
	assert.equal(readSavedState(f.cwd).status, "missing");
	for (const name of ["PhysGo", "state"]) {
		mkdirSync(join(f.cwd, name));
		writeFileSync(join(f.cwd, name, "state.json"), "{");
		const snapshot = readSavedState(f.cwd);
		assert.equal(snapshot.status, name === "PhysGo" ? "error" : "conflict");
		assert.deepEqual(snapshot.entries, []);
	}
});
test("Existing project save_content binds approval to state, mirror, context and final revision, then reads back before clearing dirty", async (t) => {
	const f = await existingSave(t);
	const before = snapshotTree(f.cwd);
	f.decision(() => false);
	assert.ok((await f.apply(f.savePlan)).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => true);
	const reply = await f.apply(f.savePlan);
	assert.ok(!reply.isError, JSON.stringify(reply.details));
	assert.partialDeepStrictEqual(reply.details, {
		ok: true,
		outcome: "committed",
		result: { status: "committed", dirtyCleared: true, revision: 5, t6: { complete: true, readback: { ok: true } } },
	});
	const { opId, contentHash } = JSON.parse(JSON.stringify(reply.details)).result;
	assert.equal(opId, `sc-${contentHash.slice(0, 32)}`);
	assert.match(f.trace.at(-1)!, /Second observation/);
	assert.match(f.trace.at(-1)!, /compare mesh/);
	const receipt = JSON.parse(readFileSync(join(f.base, ".save-backups", `${opId}.json`), "utf8"));
	assert.equal(receipt.status, "committed");
	assert.equal(receipt.entries.at(-1).file, "phases/01-demo/.physgo-status.json");
	assert.equal(receipt.contentHash, contentHash);
	assert.ok(!existsSync(join(f.base, ".save-backups/pending.json")));
	assert.partialDeepStrictEqual(JSON.parse(readFileSync(f.state, "utf8")), {
		open_questions: ["κ stable?"],
		pending_todos: ["try again"],
		continuation: { handoff: { stopped_at: "compare mesh", resume_file: "PhysGo/CONTEXT.md" } },
	});
	const md = readFileSync(f.mirror, "utf8");
	assert.match(md, /- handwritten/);
	assert.match(md, /- κ stable\?/);
	assert.doesNotMatch(md, /old question/);
	assert.match(
		readFileSync(f.context, "utf8"),
		/Spin model\n当前焦点：mesh[\s\S]*Second observation[\s\S]*First observation/,
	);
	const status = JSON.parse(readFileSync(f.status, "utf8"));
	assert.partialDeepStrictEqual(status.session, { dirty: false, revision: 5, last_saved_revision: 3 });
	assert.equal(status.phase_acceptance.accepted_by_user, false);
	assert.partialDeepStrictEqual((await f.view()).preconditions, {
		dirty: false,
		phaseRevision: 5,
		stateValid: true,
		stateDiverged: false,
	});
	const snap = snapshotTree(f.cwd);
	const reopened = await f.open();
	const again = await reopened.runtime.executeTool("workflow_apply", { op: "save_content", savePlan: f.savePlan });
	assert.ok(again.isError);
	assert.deepEqual(snapshotTree(f.cwd), snap);
});
test("Repository save_content preserves dirty for partial saves, blocks stale proposals, unknown actions and ambiguous recovery", async (t) => {
	const f = await existingSave(t);
	const { phase, preconditions, context } = f.savePlan;
	const note = { phase, preconditions, context };
	const snapshot = snapshotTree(f.cwd);
	for (const invalid of [
		{ contentHash: "a".repeat(64) },
		{ clearDirty: "true" },
		{ preconditions: { ...preconditions, dirty: false } },
		{ preconditions: { ...preconditions, phaseRevision: 3 } },
		{ preconditions: { ...preconditions, stateDigest: "a".repeat(64) } },
		{ phase: "02" },
		{ focusPlan: "01-01" },
		{ phaseAcceptance: true },
		{ context: { entries: [{ ...context.entries[0], plan: "01-99" }] } },
		{ state: { recordSession: { stoppedAt: "ok", resumeFile: "../bad" } } },
		{ t6: { dispositions: [{ key: "forged", status: "accepted" }] } },
		{ state: { pendingTodos: ["OK\n## fake"] } },
	]) {
		assert.ok((await f.apply({ ...note, ...invalid })).isError, JSON.stringify(invalid));
	}
	assert.deepEqual(snapshotTree(f.cwd), snapshot);
	f.decision(() => {
		writeFileSync(f.mirror, stateMirror.replace("Paused", "Done"));
		return true;
	});
	assert.ok((await f.apply(note)).isError);
	f.decision(() => true);
	assert.ok((await f.apply(note)).isError);
	writeFileSync(f.mirror, stateMirror);
	assert.deepEqual(snapshotTree(f.cwd), snapshot);
	const msg = await f.apply(note);
	assert.ok(!msg.isError, JSON.stringify(msg.details));
	assert.partialDeepStrictEqual(msg.details, { result: { dirtyCleared: false, revision: 4 } });
	assert.equal(readFileSync(f.mirror, "utf8"), stateMirror);
	assert.partialDeepStrictEqual((await f.view()).preconditions, { dirty: true, phaseRevision: 4 });
	const marker = join(f.base, ".save-backups/pending.json");
	writeFileSync(marker, "{}");
	assert.ok((await f.apply(f.savePlan)).isError);
	assert.ok(!(await f.open()).runtime.activeToolNames.includes("workflow_apply"));
});

test("A pending save is inspected without replay, even when dirty has already been cleared", async (t) => {
	const f = await existingSave(t);
	const original = readFileSync(f.context, "utf8");
	const saved = await f.apply(f.savePlan);
	const { opId } = JSON.parse(JSON.stringify(saved.details)).result;
	const folder = join(f.base, ".save-backups");
	const path = join(folder, `${opId}.json`);
	const marker = join(folder, "pending.json");
	const receipt = JSON.parse(readFileSync(path, "utf8"));
	const pending = { ...receipt, status: "pending", verified: 0 };
	delete pending.result;
	writeFileSync(marker, JSON.stringify(pending));
	const frozen = snapshotTree(f.cwd);
	const info = await f.view();
	assert.partialDeepStrictEqual(info.pendingSave, {
		status: "unknown",
		reason: "committed_receipt_with_pending_marker",
		requiresReview: true,
	});
	assert.ok(info.blockers.some((b: { code: string }) => b.code === "active_save_receipt"));
	assert.equal(info.saveContent, false);
	assert.deepEqual(snapshotTree(f.cwd), frozen);
	writeFileSync(path, JSON.stringify(pending));
	assert.equal((await f.view()).pendingSave.reason, "writes_match_but_unverified");
	writeFileSync(f.context, original);
	assert.equal((await f.view()).pendingSave.reason, "partial_or_conflicting_changes");
	assert.ok((await f.apply(f.savePlan)).isError);
	const forged = { ...pending, entries: [{ ...pending.entries[0], file: "../elsewhere" }] };
	writeFileSync(path, JSON.stringify(forged));
	writeFileSync(marker, JSON.stringify(forged));
	assert.equal((await f.view()).pendingSave.reason, "unverified_receipt");
	assert.ok(existsSync(marker));
});
test("Interrupted repository saves recover once across restarts and refuse divergent or damaged evidence", async (t) => {
	const f = await existingSave(t);
	const files = [f.state, f.mirror, f.context, f.status];
	const contents = () => files.map((p) => readFileSync(p, "utf8"));
	const original = contents();
	const folder = join(f.base, ".save-backups");
	const marker = join(folder, "pending.json");
	const recover = async () => {
		const fresh = await f.open();
		return fresh.runtime.executeTool("workflow_apply", { op: "save_recover" });
	};
	// Stop immediately after the first published backup, then after a project mirror.
	for (const stop of ["backup", "mirror", "receipt"]) {
		let injected = false;
		const rename = fs.renameSync,
			unlink = fs.unlinkSync;
		const hit = (path: string) => {
			if (injected) return;
			if (
				(stop === "backup" && path.startsWith(folder) && path.includes(".bak.tmp-")) ||
				(stop === "mirror" && path === f.mirror) ||
				(stop === "receipt" && path === marker)
			) {
				injected = true;
				throw Error("simulated interruption");
			}
		};
		try {
			fs.renameSync = (a, b) => {
				rename(a, b);
				if (stop !== "receipt") hit(String(b));
			};

			fs.unlinkSync = (p) => {
				if (stop === "receipt") hit(String(p));
				unlink(p);
				if (stop === "backup") hit(String(p));
			};
			syncBuiltinESMExports();
			const attempted = await f.apply(f.savePlan);
			assert.ok(attempted.isError, JSON.stringify(attempted.details));
			assert.ok(injected, stop);
		} finally {
			fs.renameSync = rename;
			fs.unlinkSync = unlink;

			syncBuiltinESMExports();
		}
		assert.match(readSavedState(f.cwd).message ?? "", /Interrupted save/);
		const pending = JSON.parse(readFileSync(marker, "utf8"));
		const action = async () => (await f.view()).pendingSave.action;
		assert.equal(
			await action(),
			stop === "receipt" ? "finish" : "restore",
			JSON.stringify((await f.view()).pendingSave),
		);
		const interrupted = contents();
		f.decision(() => false);
		assert.ok((await recover()).isError);
		assert.deepEqual(contents(), interrupted);
		f.decision(() => true);
		if (stop === "mirror") {
			const backup = join(folder, pending.entries.find((e: { file: string }) => e.file === "STATE.md").backup);
			const bytes = readFileSync(backup);
			writeFileSync(backup, "invalid");
			assert.equal(await action(), "review");
			assert.ok((await recover()).isError);
			assert.deepEqual(contents(), interrupted);
			writeFileSync(backup, bytes);
			f.decision(() => {
				writeFileSync(f.mirror, "manual edit");
				return true;
			});
			assert.ok((await recover()).isError);
			assert.equal(await action(), "review");
			assert.equal(readFileSync(f.mirror, "utf8"), "manual edit");
			writeFileSync(f.mirror, interrupted[1]);
			f.decision(() => true);
		}
		const fixed = await recover();
		assert.ok(!fixed.isError, JSON.stringify(fixed.details));
		assert.ok(!existsSync(marker));
		assert.deepEqual(contents(), stop === "receipt" ? interrupted : original);
		assert.ok((await recover()).isError);
	}
	assert.equal(readFileSync(f.context, "utf8").split("First observation").length, 2);
	assert.ok((await f.apply(f.savePlan)).isError);
});
test("A context-only save cannot be replayed by changing sessions or tool call IDs", async (t) => {
	const f = await existingSave(t);
	const { phase, preconditions } = f.savePlan;
	const plan = { phase, preconditions, context: { overview: "Freehand note" } };
	const first = await f.apply(plan);
	assert.ok(!first.isError, JSON.stringify(first.details));
	const frozen = snapshotTree(f.cwd);
	const fresh = await f.open();
	const again = await fresh.runtime.executeTool("workflow_apply", { op: "save_content", savePlan: plan });
	assert.partialDeepStrictEqual(again.details, { ok: false, error: { code: "REPLAY_REJECTED" } });
	assert.deepEqual(snapshotTree(f.cwd), frozen);
});

const evaluation = {
	plan: "01-02",
	status: "pass",
	source: "mechanical",
	evidence: ["PhysGo/phases/01-demo/work/mesh.txt"],
	criteria: [{ criterion_id: "C1", status: "pass", evidence: ["PhysGo/phases/01-demo/work/mesh.txt"] }],
};
const inspection = { plan: "01-02", reviewer: "phy-content-review", status: "pass" };
async function assessmentFixture(t: TestContext) {
	const f = await existingSave(t);
	mkdirSync(join(f.phase, "work"), { recursive: true });
	const proof = join(f.phase, "work/mesh.txt");
	writeFileSync(proof, "grid residual stable\n");
	const preflight = () => f.exec("workflow_read", { op: "review_preflight", phase: "01", plan: "01-02" });
	const source = join(f.cwd, "assessment.json");
	const { plan, ...payload } = evaluation;
	writeFileSync(source, JSON.stringify(payload));
	const direct = { op: "assessment_write", phase: "1", plan, path: "assessment.json" };
	return { ...f, proof, source, preflight, direct };
}
test("Confirmed assessments and reviews have independent revisions and recheck evidence after save", async (t) => {
	const f = await assessmentFixture(t);
	const before = snapshotTree(f.cwd);
	const status = await f.preflight();
	assert.partialDeepStrictEqual(status.details, {
		ok: true,
		result: {
			kind: "review_preflight",
			targetPlan: "01-02",
			plans: [{ planId: "01-02", readiness: { state: "missing" } }],
			semanticReview: { status: "not_evaluated", evaluatedByHarness: false },
		},
	});
	assert.deepEqual(snapshotTree(f.cwd), before);
	const input = { ...f.savePlan, assessments: [evaluation], contentReviews: [inspection] };
	const saved = await f.apply(input);
	assert.ok(!saved.isError, JSON.stringify(saved.details));
	assert.partialDeepStrictEqual(saved.details, {
		ok: true,
		result: { revision: 7, dirtyCleared: true, acceptanceChanged: false, t6: { complete: true } },
	});
	const doc = JSON.parse(readFileSync(f.status, "utf8"));
	assert.partialDeepStrictEqual(doc, {
		session: { dirty: false, revision: 7, last_saved_revision: 3 },
		phase_acceptance: { accepted_by_user: false },
	});
	assert.partialDeepStrictEqual(doc.plans["01-02"], {
		assessment: { status: "pass" },
		content_review: { status: "pass" },
		acceptance: { accepted_by_user: false },
	});
	assert.match(doc.plans["01-02"].content_review.inputs_hash, /^[a-f0-9]{64}$/);
	const after = await f.preflight();
	assert.partialDeepStrictEqual(after.details, {
		result: {
			plans: [
				{
					readiness: { ready: true, state: "final_pass" },
					planHashMatches: true,
					contentReview: { inputsMatch: true },
					acceptance: { acceptedByUser: false },
				},
			],
		},
	});
	writeFileSync(f.proof, "changed after review");
	assert.partialDeepStrictEqual((await f.preflight()).details, {
		result: {
			plans: [{ readiness: { ready: false, state: "evidence_stale" }, contentReview: { inputsMatch: false } }],
		},
	});
});
test("Review preview cannot accept a plan, borrow authority, or reuse evidence changed during approval", async (t) => {
	const f = await assessmentFixture(t);
	const input = { ...f.savePlan, assessments: [evaluation], contentReviews: [inspection] };
	const before = snapshotTree(f.cwd);
	for (const extra of [
		{ phaseAcceptance: true },
		{ assessments: [{ ...evaluation, approvedBy: "user" }] },
		{ assessments: [{ ...evaluation, phase: "02" }] },
		{ assessments: [{ ...evaluation, evidence: ["../secret"] }] },
		{ contentReviews: [{ ...inspection, inputsHash: "f".repeat(64) }] },
		{ contentReviews: [{ ...inspection, accepted: true }] },
	]) {
		assert.ok((await f.apply({ ...input, ...extra })).isError, JSON.stringify(extra));
	}
	f.decision(() => false);
	assert.ok((await f.apply(input)).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => {
		writeFileSync(f.proof, "changed during confirmation");
		return true;
	});
	assert.ok((await f.apply(input)).isError);
	writeFileSync(f.proof, "grid residual stable\n");
	assert.deepEqual(snapshotTree(f.cwd), before);
});
test("Standalone assessment_write and content_review_record use project-relative sources and recheck approval", async (t) => {
	const f = await assessmentFixture(t);
	const apply = (x: object) => f.exec("workflow_apply", x);
	const init = readFileSync(f.source);
	const original = snapshotTree(f.cwd);
	for (const path of ["../assessment.json", "/etc/passwd", "PhysGo/state.json", ".env", "./.git/a.json"])
		assert.ok((await apply({ ...f.direct, path })).isError);
	f.decision(() => {
		writeFileSync(f.source, "{}");
		return true;
	});
	assert.ok((await apply(f.direct)).isError);
	writeFileSync(f.source, init);
	assert.deepEqual(snapshotTree(f.cwd), original);
	f.decision(() => true);
	const r = await apply(f.direct);
	assert.ok(!r.isError, JSON.stringify(r.details));
	assert.partialDeepStrictEqual(r.details, { result: { written: true, revision: 5 } });
	const record = { op: "content_review_record", phase: "01", ...inspection };
	const cr = await apply(record);
	assert.ok(!cr.isError, JSON.stringify(cr.details));
	assert.partialDeepStrictEqual(cr.details, { result: { written: true, revision: 6 } });
	assert.partialDeepStrictEqual((await f.view()).preconditions, { dirty: true, phaseRevision: 6 });
	assert.partialDeepStrictEqual((await f.preflight()).details, {
		result: { plans: [{ contentReview: { inputsMatch: true }, acceptance: { acceptedByUser: false } }] },
	});
});

const freezeInput = {
	op: "content_review_snapshot",
	phase: "01",
	plan: "01-02",
	summaryTitle: "Grid convergence",
	summaryMd: "Residual decreased.\n\n误差比接近 4。",
	entry: "Mesh checked",
};
async function frozenFixture(t: TestContext) {
	const f = await assessmentFixture(t);
	writeFileSync(join(f.base, "ROADMAP.md"), "# Milestone\n");
	const apply = (input: object) => f.exec("workflow_apply", input);
	const read = (snapshotId: string) => f.exec("workflow_read", { op: "review_snapshot", snapshotId });
	const result = await apply(f.direct);
	assert.ok(!result.isError, JSON.stringify(result.details));
	const root = join(f.base, ".physgo-review-snapshots");
	const freeze = async (extra: object = {}) => {
		const reply = await apply({ ...freezeInput, ...extra });
		assert.ok(!reply.isError, JSON.stringify(reply.details));
		const data = JSON.parse(JSON.stringify(reply.details)).result;
		assert.match(data.snapshot_id, /^rs-[\da-f]{16}$/);
		return data;
	};
	return { ...f, submit: apply, read, freeze, root };
}
test("Frozen evidence is private, reproducible across sessions, superseded only for the same plan and verified on read", async (t) => {
	const f = await frozenFixture(t);
	const initial = readFileSync(f.status);
	const extra = "PhysGo/phases/01-demo/work/result.bin";
	writeFileSync(join(f.cwd, extra), Buffer.from([0xff, 0, 10, 36]));
	const first = await f.freeze({ include: [extra] });
	assert.equal(first.created, true);
	const folder = join(f.root, first.snapshot_id);
	assert.deepEqual(readFileSync(join(folder, "frozen/scope", extra)), readFileSync(join(f.cwd, extra)));
	assert.deepEqual(readFileSync(f.status), initial);
	const tree = snapshotTree(f.cwd);
	const fresh = await f.open();
	const same = await fresh.runtime.executeTool("workflow_apply", { ...freezeInput, include: [extra] });
	assert.partialDeepStrictEqual(same.details, {
		ok: true,
		result: { created: false, reused: true, snapshot_id: first.snapshot_id },
	});
	assert.partialDeepStrictEqual((await f.read(first.snapshot_id)).details, {
		ok: true,
		result: { snapshot: { status: "active" }, coverage: { ok: true } },
	});
	assert.deepEqual(snapshotTree(f.cwd), tree);
	const memo = join(folder, "frozen", "close.json");
	const saved = readFileSync(memo);
	writeFileSync(memo, JSON.stringify({ ...JSON.parse(saved.toString()), summary_md: "different" }));
	assert.ok((await f.read(first.snapshot_id)).isError);
	unlinkSync(memo);
	const legacy = await f.read(first.snapshot_id);
	assert.partialDeepStrictEqual(legacy.details, { result: { close: null, coverage: { ok: true } } });
	writeFileSync(memo, saved);
	const second = await f.freeze();
	assert.notEqual(first.snapshot_id, second.snapshot_id);
	assert.equal(JSON.parse(readFileSync(join(folder, "status.json"), "utf8")).status, "superseded");
	const msg = {
		...freezeInput,
		op: "content_review_record",
		reviewer: inspection.reviewer,
		status: "pass",
		snapshotId: second.snapshot_id,
	};
	assert.ok((await f.submit({ ...msg, summaryMd: "changed text" })).isError);
	assert.deepEqual(readFileSync(f.status), initial);
	const record = await f.submit(msg);
	assert.ok(!record.isError, JSON.stringify(record.details));
	const stored = JSON.parse(readFileSync(f.status, "utf8"));
	assert.equal(stored.plans[inspection.plan].content_review.close_payload.snapshot_id, second.snapshot_id);
	assert.equal(stored.plans[inspection.plan].acceptance.accepted_by_user, false);
	assert.partialDeepStrictEqual(stored.session, { revision: 6, dirty: true });
	const verified = await f.read(second.snapshot_id);
	assert.partialDeepStrictEqual(verified.details, { ok: true, result: { coverage: { ok: true } } });
	writeFileSync(f.proof, "tampered");
	assert.partialDeepStrictEqual((await f.read(second.snapshot_id)).details, { result: { coverage: { ok: false } } });
	assert.ok((await f.submit(msg)).isError);
});
test("A scope-only review freezes the exact files under the same approval and never grants acceptance", async (t) => {
	const f = await frozenFixture(t);
	const scope = [
		"PhysGo/PROJECT.md",
		"PhysGo/ROADMAP.md",
		"PhysGo/STATE.md",
		"PhysGo/state.json",
		"PhysGo/CONTEXT.md",
		"PhysGo/phases/01-demo/01-PLAN.md",
	];
	const msg = { ...freezeInput, op: "content_review_record", reviewer: inspection.reviewer, status: "pass", scope };
	assert.ok((await f.submit({ ...msg, scope: scope.slice(1) })).isError);
	assert.ok(!existsSync(f.root));
	const before = f.trace.length;
	const reply = await f.submit(msg);
	assert.ok(!reply.isError, JSON.stringify(reply.details));
	assert.equal(f.trace.slice(before).filter((v) => v !== "grant").length, 1);
	const record = JSON.parse(readFileSync(f.status, "utf8"));
	const id = record.plans[inspection.plan].content_review.close_payload.snapshot_id;
	assert.partialDeepStrictEqual((await f.read(id)).details, { result: { coverage: { ok: true } } });
	assert.equal(record.phase_acceptance.accepted_by_user, false);
});
test("Snapshot confirmation cannot be reused after a source changes or follow a link", async (t) => {
	const f = await frozenFixture(t);
	const before = snapshotTree(f.cwd);
	for (const include of [["../foo"], [".env"], ["PhysGo/phases/01-demo/.physgo-status.json"], ["/etc/passwd"]]) {
		assert.ok((await f.submit({ ...freezeInput, include })).isError);
	}
	f.decision(() => false);
	assert.ok((await f.submit(freezeInput)).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => {
		writeFileSync(f.proof, "changed");
		return true;
	});
	assert.ok((await f.submit(freezeInput)).isError);
	assert.ok(!existsSync(f.root));
	writeFileSync(f.proof, "grid residual stable\n");
	const original = readFileSync(f.status, "utf8");
	f.decision(() => {
		writeFileSync(f.status, JSON.stringify({ ...JSON.parse(original), archived: true }));
		return true;
	});
	assert.ok((await f.submit(freezeInput)).isError);
	assert.ok(!existsSync(f.root));
	writeFileSync(f.status, original);
	f.decision(() => true);
	const data = await f.freeze();
	const file = join(f.root, data.snapshot_id, "frozen/scope/PhysGo/PROJECT.md");
	unlinkSync(file);
	symlinkSync(join(f.base, "PROJECT.md"), file);
	const result = await f.read(data.snapshot_id);
	assert.ok(result.isError || JSON.parse(JSON.stringify(result.details)).result.coverage.ok === false);
	assert.ok((await f.submit(freezeInput)).isError);
	assert.ok((await f.read("../state.json")).isError);
});

const closureText = "结果：误差收敛。\n证据：mesh.txt。\n验证：网格加密。\n限制：未做极限外推。";
const accept = { op: "phase_acceptance", phase: "01", accepted: true, approvalQuote: "Accept phase 01." };
async function closureFixture(t: TestContext) {
	const f = await assessmentFixture(t);
	writeFileSync(join(f.base, "ROADMAP.md"), "# Milestone\n");
	writeFileSync(
		f.context,
		"# 项目工作上下文（CONTEXT）\n\n## 总览\nSpin model\n\n## Phase 01\n### 01-02 Mesh\n- 2026-12-20：energy\n",
	);
	writeFileSync(f.plan, `> primary_type: general\n## Plans\n${section("01-02", "Mesh")}`);
	writeFileSync(
		join(f.phase, ".physgo-phase.json"),
		JSON.stringify({ schema_version: 1, primary_type: "general", subtypes: [] }),
	);
	const init = JSON.parse(readFileSync(f.status, "utf8"));
	delete init.plans["01-01"];
	writeFileSync(f.status, JSON.stringify(init));
	const submit = (input: object) => f.exec("workflow_apply", input);
	const ok = async (input: object) => {
		const r = await submit(input);
		assert.ok(!r.isError, JSON.stringify(r.details));
		return JSON.parse(JSON.stringify(r.details)).result;
	};
	await ok(f.direct);
	const text = {
		phase: "01",
		plan: inspection.plan,
		summaryTitle: "Mesh",
		summaryMd: closureText,
		entry: "Grid residual verified",
	};
	const frozen = await ok({ op: "content_review_snapshot", ...text });
	const item = { ...text, snapshotId: frozen.snapshot_id };
	await ok({ ...item, op: "content_review_record", reviewer: inspection.reviewer, status: "pass" });
	const status = () => JSON.parse(readFileSync(f.status, "utf8"));
	const phaseContext = join(f.phase, "01-CONTEXT.md"),
		summary = join(f.phase, "01-SUMMARY.md");
	const plan = { phase: "01", preconditions: { dirty: true, phaseRevision: 6 }, close: [item], clearDirty: true };
	const lifecycle = join(f.base, ".physgo-review-snapshots", item.snapshotId, "status.json");
	return { ...f, submit, ok, plan, item, statusDoc: status, phaseContext, summary, lifecycle };
}
test("Save Work can offer a reviewed plan again after an ordinary save cleaned the session", async (t) => {
	const f = await closureFixture(t);
	const status = f.statusDoc();
	status.session.dirty = false;
	writeFileSync(f.status, JSON.stringify(status));
	const request = { phase: "01", preconditions: { phaseRevision: 6, dirty: false }, close: [f.item] };
	const before = snapshotTree(f.cwd);
	f.decision(() => false);
	assert.ok((await f.apply(request)).isError);
	assert.match(f.summaries.at(-1) ?? "", /验收计划 01-02/);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => true);
	const applied = await f.apply(request);
	assert.ok(!applied.isError, JSON.stringify(applied.details));
	assert.equal(f.statusDoc().session.dirty, false);
	assert.equal(f.statusDoc().phase_acceptance.accepted_by_user, false);
});
test("Closing a reviewed plan promotes the context, consumes its snapshot and keeps phase acceptance separate", async (t) => {
	const f = await closureFixture(t);
	const manager = openProductSession(f.hostOptions).manager;
	const work = stateWork(f.hostOptions.agentDir, manager);
	const notices: string[] = [];
	const request = () =>
		prepareSave(work, "/wf-save-work", f.host, new AbortController().signal, (s) => notices.push(s));
	assert.equal(await request(), undefined, "Empty save must not start an acceptance turn");
	const archive = { op: "archive", payload: { action: "records", memory: {} } };
	assert.ok(saveAllowed(work, archive, false));
	assert.ok(saveAllowed(work, { op: "advance", payload: { transition: "approve_plan" } }, false));
	work.start("/wf-save-work --maintain");
	assert.equal(saveAllowed(work, archive, false), undefined);
	assert.ok(saveAllowed(work, { op: "archive", payload: { action: "archive", type: "phase" } }, false));
	assert.ok(saveAllowed(work, { op: "save", payload: {} }, false));
	work.finish();
	assert.match(notices.at(-1)!, /Plan 01-02.*state review/);
	await request();
	assert.equal(notices.filter((s) => s.includes("state review")).length, 1);
	assert.equal(
		await prepareReview(
			work,
			async () => "Later",
			() => {},
		),
		undefined,
	);
	assert.equal(work.checking, undefined);
	work.start("/state review");
	assert.match(
		(await prepareReview(
			work,
			async (_, items) => items[1],
			() => {},
		)) ?? "",
		/Plan 01-02.*review_preflight/,
	);
	assert.ok(saveAllowed(work, accept, false));
	assert.ok(saveAllowed(work, { op: "save_content", savePlan: { phase: "01", close: [{ plan: "01-03" }] } }, false));
	assert.equal(
		saveAllowed(work, { op: "save_content", savePlan: { phase: "01", preconditions: {}, close: [f.item] } }, false),
		undefined,
	);
	const check = await f.preflight();
	assert.partialDeepStrictEqual(check.details, {
		result: { plans: [{ contentReview: { snapshotId: f.item.snapshotId } }] },
	});
	const reread = await f.exec("workflow_read", { op: "review_snapshot", snapshotId: f.item.snapshotId });
	assert.partialDeepStrictEqual(reread.details, { result: { close: f.item } });
	work.finish();
	assert.equal(work.instructions, undefined);
	const before = snapshotTree(f.cwd);
	const marks = f.summaries.length;
	assert.ok((await f.apply({ ...f.plan, context: { overview: "new results" } })).isError);
	assert.equal(f.summaries.length, marks);
	assert.ok((await f.submit(accept)).isError);
	assert.ok((await f.apply({ ...f.plan, close: [{ ...f.item, summaryMd: `${closureText} edited` }] })).isError);
	f.decision(() => false);
	assert.ok((await f.apply(f.plan)).isError);
	assert.match(f.summaries.at(-1) ?? "", /01-02[\s\S]*误差收敛[\s\S]*未做极限外推/);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => true);
	const r = await f.apply(f.plan);
	assert.ok(!r.isError, JSON.stringify(r.details));
	assert.partialDeepStrictEqual(r.details, {
		result: { closedPlans: ["01-02"], revision: 9, dirtyCleared: true, acceptanceChanged: true },
	});
	const closed = f.statusDoc();
	assert.equal(closed.plans["01-02"].acceptance.accepted_by_user, true);
	assert.equal(closed.phase_acceptance.accepted_by_user, false);
	assert.equal(closed.close_history.length, 1);
	assert.partialDeepStrictEqual((await f.preflight()).details, {
		result: { contentAlignment: { status: "aligned" } },
	});
	assert.equal(closed.close_history[0].snapshot_id, f.item.snapshotId);
	assert.equal(JSON.parse(readFileSync(f.lifecycle, "utf8")).status, "consumed");
	assert.match(readFileSync(f.summary, "utf8"), /误差收敛/);
	assert.match(readFileSync(f.phaseContext, "utf8"), /Grid residual verified/);
	assert.ok((await f.apply(f.plan)).isError);
	assert.equal(await request(), undefined);
	assert.match(notices.at(-1)!, /Phase 01.*state review/);
	const frozen = snapshotTree(f.cwd);
	assert.ok((await f.submit({ ...accept, approvalQuote: "" })).isError);
	f.decision(() => false);
	assert.ok((await f.submit(accept)).isError);
	assert.deepEqual(snapshotTree(f.cwd), frozen);
	f.decision(() => true);
	const accepted = await f.ok(accept);
	assert.equal(accepted.revision, 10);
	assert.equal(f.statusDoc().phase_acceptance.accepted_by_user, true);
	assert.match(f.summaries.at(-1) ?? "", /阶段 01[\s\S]*01-02/);
	assert.equal(await request(), undefined);
	await f.ok({ ...accept, accepted: false, approvalQuote: "Withdraw phase decision." });
	assert.equal(f.statusDoc().phase_acceptance.accepted_by_user, false);
	assert.deepEqual(f.statusDoc().plans, closed.plans);
	assert.deepEqual(f.statusDoc().close_history, closed.close_history);
});
test("Close and phase acceptance in one save still require the exact evidence at confirmation", async (t) => {
	const f = await closureFixture(t);
	const plan = { ...f.plan, phaseAcceptance: true };
	f.decision(() => {
		writeFileSync(f.proof, "changed after review");
		return true;
	});
	assert.ok((await f.apply(plan)).isError);
	assert.ok(!existsSync(f.summary));
	assert.ok(!existsSync(f.phaseContext));
	assert.equal(f.statusDoc().session.revision, 6);
	writeFileSync(f.proof, "grid residual stable\n");
	const newInput = join(f.base, "SERVERS.md");
	assert.ok(!existsSync(newInput));
	f.decision(() => {
		writeFileSync(newInput, "# New scope\n");
		return true;
	});
	assert.ok((await f.apply(plan)).isError);
	assert.ok(!existsSync(f.summary));
	unlinkSync(newInput);
	f.decision(() => true);
	const r = await f.apply(plan);
	assert.ok(!r.isError, JSON.stringify(r.details));
	assert.partialDeepStrictEqual(r.details, {
		result: { closedPlans: ["01-02"], phaseAcceptance: true, revision: 10 },
	});
	assert.equal(f.statusDoc().phase_acceptance.accepted_by_user, true);
	assert.equal(f.statusDoc().session.dirty, false);
});
test("Changing the promoted summary or evidence prevents a subsequent phase sign-off", async (t) => {
	const f = await closureFixture(t);
	await f.ok({ op: "save_content", savePlan: f.plan });
	const original = readFileSync(f.summary);
	f.decision(() => {
		writeFileSync(f.summary, "# replaced during approval\n");
		return true;
	});
	assert.ok((await f.submit(accept)).isError);
	assert.equal(f.statusDoc().phase_acceptance.accepted_by_user, false);
	writeFileSync(f.summary, original);
	f.decision(() => true);
	writeFileSync(f.proof, "changed");
	assert.ok((await f.submit(accept)).isError);
	assert.equal(f.statusDoc().session.revision, 9);
});

const discussion = {
	op: "discussion_add",
	phase: "1",
	discussionType: "question",
	status: "open",
	summary: "How sensitive is κ?",
};
test("Repository discussion index, pointer, supersession and raw copy retain a single authority", async (t) => {
	const f = await setup(t);
	const apply = (input: object) => f.exec("workflow_apply", input);
	const read = () => f.exec("workflow_read", { op: "discussion", phase: "01" });
	const state = snapshotTree(f.cwd);
	assert.partialDeepStrictEqual((await read()).details, {
		ok: true,
		result: { exists: false, count: 0, openCount: 0, entries: [], corrupt: false },
	});
	f.decision(() => false);
	assert.ok((await apply(discussion)).isError);
	assert.deepEqual(snapshotTree(f.cwd), state);
	f.decision(() => true);
	const reply = await apply(discussion);
	assert.ok(!reply.isError, JSON.stringify(reply.details));
	const id = JSON.parse(JSON.stringify(reply.details)).result.discussion_id;
	assert.match(id, /^DISC-\d{4}-\d{2}-\d{2}-01$/);
	const index = join(f.phase, "01-DISCUSSION.md");
	const prior = readFileSync(index, "utf8");
	assert.match(prior, /<!-- phy-discussion-entry: /);
	assert.match(f.trace.at(-1)!, /How sensitive is κ/);
	assert.match(f.trace.at(-1)!, /phy-discussion-entry/);
	assert.match(f.summaries.at(-1)!, /01-DISCUSSION\.md[\s\S]+question · open[\s\S]+How sensitive is κ/);
	assert.doesNotMatch(f.summaries.at(-1)!, /phy-discussion-entry|sha256|raw_pointer/);
	const ptr = { op: "discussion_pointer", phase: "01", discussionId: id, summary: "Verify later" };
	const sup = { op: "discussion_supersede", phase: "01", discussionId: id, reason: "Test at half spacing" };
	for (const request of [ptr, sup]) {
		const first = await apply(request);
		assert.ok(!first.isError, JSON.stringify(first.details));
		const snap = snapshotTree(f.cwd);
		const again = await apply(request);
		assert.partialDeepStrictEqual(again.details, { ok: true, result: { idempotent: true, written: false } });
		assert.deepEqual(snapshotTree(f.cwd), snap);
	}
	assert.ok(readFileSync(index, "utf8").startsWith(prior));
	assert.ok(readFileSync(f.context, "utf8").includes(`- (01,${id})：Verify later`));
	const next = `${id.slice(0, -1)}2`;
	const view = await read();
	assert.partialDeepStrictEqual(view.details, {
		ok: true,
		result: {
			count: 2,
			openCount: 1,
			byType: { question: 2 },
			byStatus: { superseded: 1 },
			entries: [
				{ discussion_id: id, status: "superseded", superseded_by: next },
				{ discussion_id: next, supersedes: id, summary: sup.reason, status: "open", actor: "physgo-agent" },
			],
		},
	});
	const reopened = await f.open();
	assert.partialDeepStrictEqual(
		(await reopened.runtime.executeTool("workflow_read", { op: "phase", phase: "01" })).details,
		{ result: { discussion: { entryCount: 2, openCount: 1 } } },
	);
	const source = join(f.cwd, "raw-source.md");
	writeFileSync(source, "# Evidence? No.\n");
	const raw = { op: "discussion_raw", phase: "01", date: "2026-12-24", path: "raw-source.md" };
	for (const suffix of ["", "-2"]) {
		const result = await apply(raw);
		const path = `PhysGo/phases/01-demo/work/discussions/2026-12-24${suffix}.md`;
		assert.partialDeepStrictEqual(result.details, {
			ok: true,
			result: { raw_pointer: path, discussion_registered: false },
		});
		assert.equal(readFileSync(join(f.cwd, path), "utf8"), readFileSync(source, "utf8"));
	}
	assert.partialDeepStrictEqual((await read()).details, { result: { count: 2 } });
	const after = snapshotTree(f.cwd);
	for (const [key, value] of state) if (!key.endsWith("CONTEXT.md")) assert.deepEqual(after.get(key), value, key);
});
test("Existing discussion refuses corrupt indices, stale proposals, bad IDs, unsafe sources and metadata", async (t) => {
	const f = await setup(t);
	const index = join(f.phase, "01-DISCUSSION.md");
	const raw = { op: "discussion_raw", phase: "01", date: "2026-12-24", path: "source.md" };
	const source = join(f.cwd, raw.path);
	writeFileSync(source, "original");
	const apply = (input: object) => f.exec("workflow_apply", input);
	const before = snapshotTree(f.cwd);
	for (const bad of [
		{ ...discussion, summary: "x\n## another" },
		{ ...discussion, status: "approved" },
		{ ...discussion, actor: "user" },
		{ ...discussion, payload: {} },
		{ ...discussion, discussionType: "result" },
		{ ...discussion, summary: "a".repeat(801) },
		{ ...discussion, summary: "\ud800" },
		{ op: "discussion_pointer", phase: "01", discussionId: "DISC-2026-12-24-02" },
		{ ...raw, path: "../source.md" },
		{ ...raw, path: "PhysGo/state.json" },
		{ ...raw, date: "../x" },
	]) {
		assert.ok((await apply(bad)).isError, JSON.stringify(bad));
	}
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => {
		writeFileSync(source, "modified");
		return true;
	});
	assert.ok((await apply(raw)).isError);
	assert.ok(!existsSync(join(f.phase, "work")));
	f.decision(() => {
		writeFileSync(index, "<!-- phy-discussion-entry: {broken} -->\n");
		return true;
	});
	assert.ok((await apply(discussion)).isError);
	f.decision(() => true);
	assert.partialDeepStrictEqual((await f.exec("workflow_read", { op: "discussion", phase: "01" })).details, {
		result: { corrupt: true },
	});
	assert.ok((await apply(discussion)).isError);
	unlinkSync(index);
	symlinkSync(f.context, index);
	assert.ok((await apply(discussion)).isError);
	unlinkSync(index);
	writeFileSync(join(f.base, ".physgo-renumber-1.json"), "{}");
	assert.ok((await apply(discussion)).isError);
	unlinkSync(join(f.base, ".physgo-renumber-1.json"));
	writeFileSync(f.status, JSON.stringify({ schema_version: 1, archive: { id: "archived" } }));
	assert.ok((await apply(discussion)).isError);
	assert.ok(!existsSync(index));
});

function planningStatus(f: Awaited<ReturnType<typeof setup>>) {
	const data = JSON.parse(readFileSync(f.status, "utf8"));
	data.plans = {
		"01-01": {
			assessment: {
				status: "pass",
				source: "mechanical",
				evidence: ["work/error.md"],
				updated_at: "2026-12-27T00:00:00+00:00",
			},
			acceptance: { accepted_by_user: false },
		},
		"01-02": { acceptance: { accepted_by_user: false } },
	};
	writeFileSync(f.status, JSON.stringify(data));
}
const sync = { op: "phase_sync_plan", phase: "01" };
const revise = (content: string) => ({ op: "plan", payload: { phaseId: "01", content } });
test("Repository phase sync hashes canonical sections, invalidates only changed judgements and retains historical decisions", async (t) => {
	const f = await setup(t);
	planningStatus(f);
	const original = readFileSync(f.state);
	const first = await f.exec("workflow_apply", sync);
	assert.partialDeepStrictEqual(first.details, {
		ok: true,
		result: { phase_number: "01", written: true, staled_on_plan_change: [], revision: 5 },
	});
	const baseline = JSON.parse(readFileSync(f.status, "utf8"));
	assert.match(baseline.plan_decl_hash, /^[a-f0-9]{64}$/);
	assert.match(baseline.plans["01-01"].plan_hash, /^[a-f0-9]{64}$/);
	writeFileSync(f.plan, text.replace("First test", "First test  ").replaceAll("\n", "\r\n"));
	assert.partialDeepStrictEqual((await f.exec("workflow_apply", sync)).details, {
		result: { staled_on_plan_change: [], revision: 6 },
	});
	writeFileSync(f.plan, text.replace("First test", "Mesh limit"));
	const second = await f.exec("workflow_apply", sync);
	assert.partialDeepStrictEqual(second.details, {
		ok: true,
		result: { staled_on_plan_change: ["01-01"], revision: 7 },
	});
	const status = JSON.parse(readFileSync(f.status, "utf8"));
	assert.deepEqual(status.plans["01-02"], baseline.plans["01-02"]);
	assert.equal(status.plans["01-01"].assessment.stale_reason, "plan_changed");
	assert.equal(status.plans["01-01"].acceptance.stale, true);
	assert.deepEqual(status.plans["01-01"].assessment.evidence, ["work/error.md"]);
	assert.deepEqual(status.phase_acceptance, baseline.phase_acceptance);
	assert.deepEqual(readFileSync(f.state), original);
});
test("Shared constraints and individual section hashes survive an independent addition and owner sync", async (t) => {
	const f = await setup(t);
	planningStatus(f);
	const content = (ids: string[]) =>
		"# Phase 01\n> primary_type: derivation (+ subtypes: computation)\nShared limit 0.02\n## Plans\n" +
		ids.map((k) => section(k, "Task " + k)).join("");
	const ids = ["01-01", "01-02", "01-03", "01-04", "01-05"];
	const initial = JSON.parse(readFileSync(f.status, "utf8"));
	const assessed = initial.plans["01-01"];
	assessed.acceptance = { accepted_by_user: true, accepted_at: "2026-12-27T00:00:00+00:00" };
	initial.plans["01-03"] = structuredClone(assessed);
	initial.plans["01-04"] = { assessment: { ...assessed.assessment, stale: true, stale_reason: "earlier_review" } };
	initial.plans["01-05"] = {};
	writeFileSync(f.plan, content(ids));
	writeFileSync(f.status, JSON.stringify(initial));
	const status = () => JSON.parse(readFileSync(f.status, "utf8"));
	const apply = async (input: object) => {
		const reply = await f.exec("workflow_apply", input);
		assert.ok(!reply.isError, JSON.stringify(reply.details));
		return JSON.parse(JSON.stringify(reply.details)).result;
	};
	await apply(sync);
	const before = status();
	const legacy = { ...before };
	delete legacy.plan_shared_hash;
	writeFileSync(f.status, JSON.stringify(legacy));
	ids.push("01-06");
	assert.deepEqual((await apply(revise(content(ids)))).staled_on_plan_change, []);
	assert.deepEqual(status().plans, before.plans);
	assert.deepEqual(status().phase_acceptance, before.phase_acceptance);
	assert.deepEqual((await apply(sync)).staled_on_plan_change, []);
	const owner = () => {
		const child = spawnSync(
			"python3",
			[
				"-B",
				"-c",
				"from physgo.status_ops import sync_plan_hashes; import json,sys; print(json.dumps(sync_plan_hashes(sys.argv[1],'01')))",
				f.cwd,
			],
			{
				encoding: "utf8",
				env: { ...process.env, PYTHONPATH: join(import.meta.dirname, "../../features/workflow/owner/src") },
			},
		);
		assert.equal(child.status, 0, child.stderr);
		const result = JSON.parse(child.stdout);
		assert.equal(result.written, true, child.stdout);
		return result;
	};
	ids.push("01-07");
	writeFileSync(f.plan, content(ids));
	assert.deepEqual(owner().staled_on_plan_change, []);
	writeFileSync(f.plan, content(ids.slice().reverse()).replaceAll("\n", "  \r\n"));
	assert.deepEqual((await apply(sync)).staled_on_plan_change, []);
	writeFileSync(f.plan, content(ids).replace("Task 01-03", "Correction"));
	assert.deepEqual((await apply(sync)).staled_on_plan_change, ["01-03"]);
	assert.deepEqual(status().plans["01-01"], before.plans["01-01"]);
	writeFileSync(
		f.plan,
		content(ids).replace("Task 01-03", "Correction").replace("Shared limit 0.02", "Shared limit 0.03"),
	);
	assert.deepEqual((await apply(sync)).staled_on_plan_change, ["01-01"]);
	assert.equal(status().plans["01-04"].assessment.stale_reason, "earlier_review");
	assert.equal(status().plans["01-01"].acceptance.stale, true);
	assert.deepEqual(owner().staled_on_plan_change, []);
	assert.deepEqual((await apply(sync)).staled_on_plan_change, []);
	writeFileSync(f.status, JSON.stringify(before));
	const metaPath = join(f.phase, ".physgo-phase.json");
	writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(readFileSync(metaPath, "utf8")), subtypes: ["general"] }));
	writeFileSync(f.plan, content(ids).replace("computation", "general"));
	assert.deepEqual(owner().staled_on_plan_change, ["01-01", "01-03"]);
	assert.deepEqual((await apply(sync)).staled_on_plan_change, []);
});
test("Repository PLAN edits bind one inspected section and leave handwritten neighbouring bytes intact", async (t) => {
	for (const mode of ["full", "local"] as const) {
		const f = await setup(t);
		planningStatus(f);
		const state = JSON.parse(readFileSync(f.state, "utf8"));
		state.position.current_phase = "09";
		state.position.current_plan = "09-01";
		writeFileSync(f.state, JSON.stringify(state));
		const root = join(f.base, "phases", "08-target");
		renameSync(f.phase, root);
		const file = join(root, "08-PLAN.md"),
			status = join(root, ".physgo-status.json");
		renameSync(join(root, "01-PLAN.md"), file);
		const baseline = JSON.parse(readFileSync(status, "utf8"));
		baseline.plans = { "08-01": baseline.plans["01-01"], "08-03": baseline.plans["01-01"] };
		writeFileSync(status, JSON.stringify(baseline));
		const header = text.split("## Plans")[0].replace("01", "08") + "基于 08-DISCUSSION.md §2\n## Plans\n";
		const original = (
			header +
			[1, 2, 3, 4, 5].map((i) => section("08-0" + i, "子任务 " + i) + "\n<!-- 手写注释 " + i + " -->\n\n").join("")
		).replaceAll("\n", "\r\n");
		const before = "C1: compare errors",
			after = "C1: 比较误差 ≤ 0.05";
		const expected = original.replace(/(### 08-03[\s\S]*?)C1: compare errors/, "$1" + after);
		writeFileSync(file, original);
		const invoke = (payload: object) => f.exec("workflow_apply", { op: "plan", payload });
		const update = { phaseId: "08", planId: "08-03", before, after };
		const inspect = { op: "inspect", payload: { target: "plan", phaseId: "08", planId: "08-03" } };
		const read = () => f.exec("workflow_read", inspect);
		assert.ok(!(await f.exec("workflow_apply", { op: "phase_sync_plan", phase: "08" })).isError);
		const snapshot = readFileSync(status, "utf8");
		const readback = await read();
		assert.ok(!readback.isError, JSON.stringify(readback.details));
		const payload = mode === "full" ? { phaseId: "08", content: expected } : update;
		const saved = await invoke(payload);
		assert.ok(!saved.isError, JSON.stringify(saved.details));
		assert.partialDeepStrictEqual(saved.details, { result: { staled_on_plan_change: ["08-03"] } });
		assert.equal(readFileSync(file, "utf8"), expected);
		assert.deepEqual(JSON.parse(readFileSync(status, "utf8")).plans["08-01"], JSON.parse(snapshot).plans["08-01"]);
		const fresh = await f.open();
		const result = await fresh.runtime.executeTool("workflow_read", inspect);
		assert.match(JSON.stringify(result.details), /比较误差/);
		const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
		t.diagnostic(
			mode +
				" plan inputs=" +
				(2 * bytes(inspect) + bytes({ op: "plan", payload })) +
				" replies=" +
				[readback, saved, result].reduce((n, r) => n + bytes(r.content), 0),
		);
		if (mode === "local") {
			assert.match(JSON.stringify(readback.details), /08-DISCUSSION/);
			const summary = f.summaries.at(-1)!;
			assert.match(summary, /08-03[\s\S]*− C1: compare errors[\s\S]*\+ C1: 比较误差/);
			assert.doesNotMatch(summary, /手写注释/);
			assert.match(f.trace.at(-1)!, /手写注释 5/);
			assert.ok((await invoke({ ...update, before: after, after: before })).isError);
		}
	}
});
test("Repository PLAN patch refuses missing versions, crossed sections and concurrent edits, recovers interrupted status", async (t) => {
	const f = await setup(t);
	planningStatus(f);
	const inspect = () =>
		f.exec("workflow_read", { op: "inspect", payload: { target: "plan", phaseId: "01", planId: "01-01" } });
	const update = {
		phaseId: "01",
		planId: "01-01",
		before: "- C1: compare errors",
		after: "- C1: absolute error < 0.005",
	};
	const send = (payload: object = update) => f.exec("workflow_apply", { op: "plan", payload });
	const initial = snapshotTree(f.cwd);
	assert.ok((await send()).isError);
	assert.ok(!(await inspect()).isError);
	for (const payload of [
		{ content: text },
		{ phaseId: "02" },
		{ planId: "01-02" },
		{ path: "other" },
		{ before: "**" },
		{ after: "### 01-03 added" },
		{ after: "" },
		{ before: "compare errors\n### 01-02" },
	])
		assert.ok((await send({ ...update, ...payload })).isError);
	assert.deepEqual(snapshotTree(f.cwd), initial);
	assert.equal(f.trace.length, 0);
	f.decision(() => false);
	assert.ok((await send()).isError);
	assert.deepEqual(snapshotTree(f.cwd), initial);
	const manual = text + "<!-- 手写 -->\n";
	f.decision(() => {
		writeFileSync(f.plan, manual);
		return true;
	});
	assert.ok((await send()).isError);
	assert.equal(readFileSync(f.plan, "utf8"), manual);
	f.decision(() => true);
	assert.ok((await send()).isError);
	writeFileSync(f.plan, text + section("01-01", "conflict"));
	assert.ok((await send()).isError);
	writeFileSync(f.plan, manual);
	assert.ok(!(await inspect()).isError);
	const old = readFileSync(f.status);
	const rename = fs.renameSync;
	let interrupted = false;
	try {
		fs.renameSync = (a, b) => {
			rename(a, b);
			if (String(b) === f.status) {
				interrupted = true;
				throw Error("interrupted status");
			}
		};
		syncBuiltinESMExports();
		assert.ok((await send()).isError);
	} finally {
		fs.renameSync = rename;
		syncBuiltinESMExports();
	}
	assert.ok(interrupted);
	assert.equal(readFileSync(f.plan, "utf8"), manual);
	const fresh = await f.open();
	const recovery = await fresh.runtime.executeTool("workflow_apply", { op: "save_recover" });
	assert.ok(!recovery.isError, JSON.stringify(recovery.details));
	assert.deepEqual(readFileSync(f.status), old);
	assert.ok(!(await inspect()).isError);
	assert.ok(!(await send()).isError);
	assert.equal(readFileSync(f.plan, "utf8"), manual.replace(update.before, update.after));
});
test("Repository PLAN changes require preview confirmation, retain backups, update status and survive restart", async (t) => {
	const f = await setup(t);
	planningStatus(f);
	const next = text + section("01-03", "Recover the limiting case");
	const original = snapshotTree(f.cwd);
	f.decision(() => false);
	assert.ok((await f.exec("workflow_apply", revise(next))).isError);
	assert.deepEqual(snapshotTree(f.cwd), original);
	assert.ok(!f.trace.includes("grant"));
	assert.match(f.trace[0], /Recover the limiting case/);
	assert.match(
		f.summaries[0],
		/01-PLAN\.md[\s\S]+\.physgo-status\.json · revision 4 → 5[\s\S]+新增计划 · 01-03[\s\S]+Recover the limiting case/,
	);
	assert.doesNotMatch(f.summaries[0], /sha256|refine mesh|Replace PLAN/);
	f.decision(() => true);
	const before = readFileSync(f.status, "utf8");
	const written = await f.exec("workflow_apply", revise(next));
	assert.partialDeepStrictEqual(written.details, {
		ok: true,
		op: "plan",
		result: { phase_number: "01", written: true, revision: 5 },
	});
	const { backups } = (written.details as { result: { backups: string[] } }).result;
	assert.deepEqual(backups.map((p) => readFileSync(join(f.cwd, p), "utf8")).sort(), [before, text].sort());
	assert.equal(readFileSync(f.plan, "utf8"), next);
	assert.equal(JSON.parse(readFileSync(f.status, "utf8")).session.dirty, true);
	const again = await f.open();
	const reopened = await again.runtime.executeTool("workflow_read", {
		op: "inspect",
		payload: { target: "plan", phaseId: "01", planId: "01-03" },
	});
	assert.match(JSON.stringify(reopened.details), /Recover the limiting case/);
	assert.ok((await f.exec("workflow_apply", revise(next))).isError);
});
test("PLAN changes reject injected fields, malformed metadata, missing sections, duplicate keys, lock contention and stale input", async (t) => {
	const f = await setup(t);
	planningStatus(f);
	const next = text.replace("First test", "Refine the mesh");
	const before = snapshotTree(f.cwd);
	for (const bad of [
		{ ...sync, approved: true },
		{ ...sync, phase: "../01" },
		{ ...sync, payload: {} },
		revise(next.replace("方法指引", "无效")),
		revise(next.replace("primary_type: derivation", "primary_type: general")),
		revise(next + section("01-02", "dup")),
		revise(next.replace("01-02", "01-03")),
	]) {
		assert.ok((await f.exec("workflow_apply", bad)).isError);
	}
	assert.deepEqual(snapshotTree(f.cwd), before);
	const prior = readFileSync(f.status, "utf8");
	f.decision(() => {
		writeFileSync(f.status, `${prior} `);
		return true;
	});
	assert.ok((await f.exec("workflow_apply", revise(next))).isError);
	assert.equal(readFileSync(f.plan, "utf8"), text);
	assert.equal(readFileSync(f.status, "utf8"), `${prior} `);
	f.decision(() => true);
	const fd = openSync(join(f.base, ".physgo.lock"), "wx", 0o600);
	try {
		assert.equal(spawnSync("/usr/bin/flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", fd] }).status, 0);
		assert.ok((await f.exec("workflow_apply", revise(next))).isError);
		assert.equal(readFileSync(f.plan, "utf8"), text);
	} finally {
		closeSync(fd);
	}
	writeFileSync(f.status, prior.replace('"revision":4', '"revision":-1'));
	assert.ok((await f.exec("workflow_apply", sync)).isError);
});

test("Repository PLAN rejects ambiguous sections, broken UTF-16, pending transactions and noncanonical prior files", async (t) => {
	const f = await setup(t);
	planningStatus(f);
	const before = snapshotTree(f.cwd);
	for (const content of [
		`${text}\ud800`,
		`\`\`\`md\n${text}\n\`\`\``,
		`<!--\n${text}\n-->`,
		`${text}> primary_type: general\n`,
	]) {
		assert.ok((await f.exec("workflow_apply", revise(content))).isError);
	}
	assert.ok((await f.exec("workflow_apply", { ...save, payload: { ...save.payload, entry: "\ud800" } })).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
	writeFileSync(f.plan, "# Existing notes without any plan sections");
	assert.ok((await f.exec("workflow_apply", revise(text))).isError);
	assert.match(readFileSync(f.plan, "utf8"), /Existing notes/);
	writeFileSync(f.plan, text);
	mkdirSync(join(f.base, ".plan-backups"));
	writeFileSync(join(f.base, ".plan-backups/pending.json"), "{}");
	assert.ok((await f.exec("workflow_apply", sync)).isError);
	assert.ok(!(await f.open()).runtime.activeToolNames.includes("workflow_apply"));
});
test("Zero plan ids and undeclared fields are refused", async (t) => {
	const f = await setup(t);
	planningStatus(f);
	const before = snapshotTree(f.cwd);
	assert.ok((await f.exec("workflow_apply", revise(text.replace("1-1 First", "01-0012 First")))).isError);
	assert.ok((await f.exec("workflow_apply", revise(text + section("01-00", "Invalid")))).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
});
test("New phase PLAN is written under the existing phase, never via model supplied paths", async (t) => {
	const f = await setup(t);
	unlinkSync(f.status);
	unlinkSync(f.plan);
	const result = await f.exec("workflow_apply", revise(text));
	assert.partialDeepStrictEqual(result.details, { ok: true, result: { revision: 1, backups: [] } });
	assert.equal(readFileSync(f.plan, "utf8"), text);
	assert.equal(JSON.parse(readFileSync(f.status, "utf8")).phase_acceptance.accepted_by_user, false);
});
test("Repository save_plan is an advisory, branch-backed preflight and never invents a clean mirror or a reviewed T6", async (t) => {
	const f = await setup(t);
	const before = snapshotTree(f.cwd);
	const view = await f.exec("workflow_read", { op: "save_plan" });
	assert.partialDeepStrictEqual(view.details, {
		ok: true,
		readOnly: true,
		result: {
			kind: "save_plan",
			phase: "01",
			readyToCommit: false,
			requiresHumanApproval: true,
			preconditions: { phaseRevision: 4, dirty: true, stateDiverged: null, t6Provided: true, t6Complete: false },
			t6: { readback: { performed: false } },
			position: { currentPlan: "01-02" },
		},
	});
	assert.match(JSON.stringify(view.details), /readback-not-performed/);
	const result = (view.details as { result: Record<string, unknown> }).result;
	const opId = result.opId;
	const planHash = result.planHash;
	assert.equal(typeof opId, "string");
	assert.equal(typeof planHash, "string");
	assert.match(planHash as string, /^[0-9a-f]{64}$/);
	assert.equal(opId, `save-${(planHash as string).slice(0, 16)}`);

	assert.partialDeepStrictEqual(result, {
		steps: [{ kind: "clear_dirty", expectedRevision: 4, requiresHumanApproval: true, requiresT6Complete: true }],
		semanticAcceptance: { status: "not_evaluated", authority: "user", autoAccepted: false },
	});
	assert.ok(typeof result.generatedAt === "string" && Number.isFinite(Date.parse(result.generatedAt)));
	const again = await f.exec("workflow_read", { op: "save_plan" });
	assert.partialDeepStrictEqual(again.details, { result: { opId, planHash } });
	assert.ok((await f.exec("workflow_read", { op: "save_plan", phase: "01" })).isError);
	assert.deepEqual(f.trace, []);
	assert.deepEqual(snapshotTree(f.cwd), before);
});
test("Existing repository loads authoritative project name, shared phase plans, session and separate acceptance", async (t) => {
	const f = await setup(t);
	const before = snapshotTree(f.cwd);
	const expect = async (input: object, value: unknown) => {
		const r = await f.exec("workflow_read", input);
		assert.partialDeepStrictEqual(r.details, { ok: true, result: value });
	};
	await expect(
		{ op: "resume" },
		{
			status: "ready",
			project: { name: "Ising model", mode: "standard" },
			focusPhase: { phaseType: "derivation", planIds: ["01-01", "01-02"], session: { revision: 4, dirty: true } },
			context: { overview: "Spin model" },
			handoff: { stoppedAt: "refine step" },
		},
	);
	await expect(
		{ op: "snapshot" },
		{
			phases: [{ phaseId: "01", planIds: ["01-01", "01-02"], subtypes: ["computation"] }],
			position: { progressPercent: 12 },
		},
	);
	await expect(
		{ op: "phase", phase: "1" },
		{
			plans: [
				{ planId: "01-01" },
				{ planId: "01-02", assessment: { stale: true, status: "partial" }, acceptance: { acceptedByUser: false } },
			],
			phaseAcceptance: { acceptedByUser: false },
		},
	);
	await expect({ op: "conventions" }, { convention_lock: { natural_units: "c=1" } });
	const r = await f.exec("workflow_read", {
		op: "inspect",
		payload: { target: "plan", phaseId: "01", planId: "1-2" },
	});
	assert.ok(!r.isError, JSON.stringify(r.details));
	assert.match(JSON.stringify(r.details), /Second test/);
	assert.doesNotMatch(JSON.stringify(r.details), /First test/);
	assert.deepEqual(snapshotTree(f.cwd), before);
});
test("A legacy PROJECT.md title identifies a version 1 project without rewriting state or granting approval", async (t) => {
	const f = await setup(t);
	const state = JSON.parse(readFileSync(f.state, "utf8"));
	delete state.project_reference.project_name;
	const bytes = JSON.stringify(state);
	writeFileSync(f.state, bytes);
	writeFileSync(join(f.base, "PROJECT.md"), "# Legacy mesh\n");
	const { runtime } = await f.open();
	assert.partialDeepStrictEqual((await runtime.executeTool("workflow_read", { op: "resume" })).details, {
		result: { project: { name: "Legacy mesh" } },
	});
	assert.ok(runtime.activeToolNames.includes("workflow_apply"));
	const before = snapshotTree(f.cwd);
	f.decision(() => false);
	await runtime.executeTool("workflow_apply", save);
	assert.ok(!f.trace.includes("grant"));
	assert.match(f.trace[0], /Coarse grid failed/);
	assert.deepEqual(snapshotTree(f.cwd), before);
	assert.equal(readFileSync(f.state, "utf8"), bytes);
});

test("Existing repository saves one confirmed context entry, keeps dirty and acceptance unchanged and resumes after restart", async (t) => {
	const f = await setup(t);
	const original = readFileSync(f.context, "utf8");
	const files = [f.state, f.plan, f.status, join(f.hostOptions.agentDir, "workflow.json")];
	const bytes = files.map((p) => readFileSync(p));
	const writes = f.host.turnFiles;
	assert.ok(writes);
	writes.start(f.host.runtime.session.id);
	const r = await f.exec("workflow_apply", save);
	assert.deepEqual(writes.finish(), [{ path: f.context, before: original, after: readFileSync(f.context, "utf8") }]);
	assert.partialDeepStrictEqual(r.details, {
		ok: true,
		outcome: "committed",
		result: { file: "PhysGo/CONTEXT.md", phase: "01", plan: "01-02", scope: "context_entry" },
	});
	assert.equal(f.trace.length, 1);
	assert.ok(!f.trace.includes("grant"));
	assert.match(f.trace[0], /Coarse grid failed/);
	assert.match(f.trace[0], /PhysGo\/CONTEXT.md/);
	assert.match(readFileSync(f.context, "utf8"), /first\n+### 01-02\n- [0-9-]+：Coarse grid failed.*\n+## Phase 02/);
	const backup = (r.details as { result: { backup: string } }).result.backup;
	assert.equal(readFileSync(join(f.cwd, backup), "utf8"), original);
	assert.deepEqual(
		files.map((p) => readFileSync(p)),
		bytes,
	);
	assert.ok(!existsSync(join(f.base, "state/state.json")));
	for (const name of ["write", "edit", "bash", "background"])
		assert.ok(
			f.host.runtime.tools.some((x) => x.name === name),
			name,
		);
	const again = await f.open();
	assert.match(
		JSON.stringify((await again.runtime.executeTool("workflow_read", { op: "resume" })).details),
		/Coarse grid failed/,
	);
	assert.ok((await again.runtime.executeTool("workflow_apply", save)).isError);
	assert.equal(readFileSync(f.context, "utf8").split("Coarse grid").length, 2);
});
test("Repository confirmation rejects stale context, tampered status, plan, injected fields and links", async (t) => {
	const f = await setup(t);
	const before = snapshotTree(f.cwd);
	f.decision(() => false);
	assert.ok((await f.exec("workflow_apply", save)).isError);
	assert.equal(f.trace.length, 1);
	for (const extra of [{ phaseId: "04" }, { planId: "01-03" }, { entry: "inject\n## Phase 02" }, { approved: true }]) {
		assert.ok((await f.exec("workflow_apply", { op: "save", payload: { ...save.payload, ...extra } })).isError);
	}
	assert.deepEqual(snapshotTree(f.cwd), before);
	for (const p of [f.status, f.state, f.plan, f.context]) {
		const original = readFileSync(p, "utf8");
		f.decision(() => {
			writeFileSync(p, `${original} `);
			return true;
		});
		assert.ok((await f.exec("workflow_apply", save)).isError, p);
		assert.equal(readFileSync(p, "utf8"), `${original} `);
		writeFileSync(p, original);
		assert.deepEqual(snapshotTree(f.cwd), before);
	}
	f.decision(() => true);
	writeFileSync(f.plan, text + section("01-02", "duplicate"));
	assert.ok((await f.exec("workflow_apply", save)).isError);
	writeFileSync(f.plan, text);
	unlinkSync(f.status);
	symlinkSync(f.state, f.status);
	const linked = snapshotTree(f.cwd);
	const partial = await f.exec("workflow_read", { op: "phase", phase: "01" });
	assert.partialDeepStrictEqual(partial.details, {
		ok: true,
		readOnly: true,
		result: { complete: false, phase: "01" },
	});
	const unavailable = (partial.details as { result: { unavailableSources: string[] } }).result.unavailableSources;
	assert.ok(unavailable.some((name) => name.includes("01-demo/.physgo-status.json")));
	assert.ok((await f.exec("workflow_apply", save)).isError);
	assert.deepEqual(snapshotTree(f.cwd), linked);
});
test("Existing repository in explicit read mode cannot save", async (t) => {
	const f = await setup(t, "read");
	assert.ok(!f.host.runtime.tools.some((x) => x.name === "workflow_apply"));
	assert.ok((await f.exec("workflow_apply", save)).isError);
	assert.deepEqual(f.trace, []);
});

test("Existing repository cannot write around the original POSIX project lock or follow a linked backup folder", async (t) => {
	const f = await setup(t);
	const lock = join(f.base, ".physgo.lock");
	const fd = openSync(lock, "wx", 0o600);
	try {
		const result = spawnSync("/usr/bin/flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
		assert.equal(result.status, 0);
		const original = snapshotTree(f.cwd);
		const denied = await f.exec("workflow_apply", save);
		assert.partialDeepStrictEqual(denied.details, {
			ok: false,
			outcome: "not_committed",
			error: { code: "CONFLICT" },
		});
		assert.deepEqual(snapshotTree(f.cwd), original);
	} finally {
		closeSync(fd);
	}
	const destination = join(f.root, "external");
	mkdirSync(destination);
	symlinkSync(destination, join(f.base, ".context-backups"));
	const before = snapshotTree(f.cwd);
	assert.ok((await f.exec("workflow_apply", save)).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
	assert.equal(snapshotTree(destination).size, 1);
});
test("Unresolved legacy mirror and transaction states never enable writes", async (t) => {
	const f = await setup(t);
	const state = JSON.parse(readFileSync(f.state, "utf8"));
	writeFileSync(f.state, JSON.stringify({ ...state, mirror_sync_pending: true }));
	assert.ok(!(await f.open()).runtime.activeToolNames.includes("workflow_apply"));
	assert.ok((await f.exec("workflow_apply", save)).isError);
	writeFileSync(f.state, JSON.stringify(state));
	writeFileSync(join(f.base, ".physgo-wal.json"), "{}");
	assert.ok(!(await f.open()).runtime.activeToolNames.includes("workflow_apply"));
	assert.ok((await f.exec("workflow_apply", save)).isError);
	assert.deepEqual(
		f.trace.filter((x) => x !== "grant"),
		[],
	);
});

const deficiency = { symptom: "输出消失", expected: "保持工作", actual: "停止", evidence: "观察日志 14" };
test("Repository deficiency_add uses the shared approval gate, reads back, deduplicates and preserves project status", async (t) => {
	const f = await existingSave(t);
	const state = readFileSync(f.state),
		status = readFileSync(f.status);
	const ledger = join(f.base, "DEFICIENCIES.md");
	const add = (patch: object = {}) => f.exec("workflow_apply", { op: "deficiency_add", ...deficiency, ...patch });
	const before = snapshotTree(f.cwd);
	f.decision(() => false);
	assert.ok((await add()).isError);
	assert.equal(f.trace.length, 1);
	assert.match(f.trace.at(-1)!, /PhysGo\/DEFICIENCIES\.md/);
	assert.match(f.trace.at(-1)!, /观察日志 14/);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => true);
	for (const patch of [
		{ source: "other" },
		{ phase: "01", plan: "02-01" },
		{ status: "fixed" },
		{ approvalQuote: "OK" },
		{ path: "elsewhere" },
	]) {
		assert.ok((await add(patch)).isError);
	}
	assert.deepEqual(snapshotTree(f.cwd), before);
	const saved = await add();
	assert.partialDeepStrictEqual(saved.details, {
		ok: true,
		result: { id: "D-001", duplicate: false, status: "candidate", stateChanged: false },
	});
	const original = readFileSync(ledger, "utf8");
	assert.match(original, /· project · D-001\n- 状态: candidate\n- 来源: user/);
	const after = snapshotTree(f.cwd);
	const reopened = await f.open();
	const duplicate = await reopened.runtime.executeTool("workflow_apply", {
		op: "deficiency_add",
		...deficiency,
		evidence: "different",
	});
	assert.partialDeepStrictEqual(duplicate.details, { ok: true, result: { id: "D-001", duplicate: true } });
	assert.deepEqual(snapshotTree(f.cwd), after);
	const next = await add({ phase: "01", plan: "01-02", source: "code-review", status: "open", code: "TOOL" });
	assert.partialDeepStrictEqual(next.details, { ok: true, result: { id: "D-002", duplicate: false, status: "open" } });
	const { backups } = JSON.parse(JSON.stringify(next.details)).result;
	assert.equal(readFileSync(join(f.cwd, backups[0]), "utf8"), original);
	assert.partialDeepStrictEqual((await f.exec("workflow_read", { op: "deficiency_report" })).details, {
		result: { counts: { entries: 2, by_status: { candidate: 1, open: 1 } } },
	});
	assert.deepEqual(readFileSync(f.state), state);
	assert.deepEqual(readFileSync(f.status), status);
});

test("Repository save_content reads back the ledger before clearing dirty and rejects cross-session replay", async (t) => {
	const f = await existingSave(t);
	const ledger = join(f.base, "DEFICIENCIES.md");
	const plan = {
		...f.savePlan,
		deficiencies: [
			deficiency,
			{ ...deficiency, phase: "02", surface: "tool" },
			{ ...deficiency, evidence: "duplicate" },
		],
	};
	const before = snapshotTree(f.cwd);
	assert.ok((await f.apply({ ...plan, deficiencies: [{ ...deficiency, source: "user" }] })).isError);
	f.decision(() => false);
	assert.ok((await f.apply(plan)).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => true);
	const reply = await f.apply(plan);
	assert.ok(!reply.isError, JSON.stringify(reply.details));
	assert.partialDeepStrictEqual(reply.details, {
		result: {
			dirtyCleared: true,
			t6: { complete: true, readback: { ok: true } },
			deficienciesWritten: 2,
			revision: 5,
		},
	});
	const { opId, deficiencies } = JSON.parse(JSON.stringify(reply.details)).result;
	assert.deepEqual(
		deficiencies.map((e: { id: string; duplicate: boolean }) => [e.id, e.duplicate]),
		[
			["D-001", false],
			["D-002", false],
			["D-001", true],
		],
	);
	const body = readFileSync(ledger, "utf8");
	assert.match(body, /· project · D-001\n- 状态: candidate\n- 来源: save-work/);
	assert.match(body, /· 02 · D-002/);
	const archive = join(f.base, ".save-backups");
	const receipt = JSON.parse(readFileSync(join(archive, `${opId}.json`), "utf8"));
	assert.equal(receipt.status, "committed");
	assert.equal(receipt.entries.at(-1).file, "phases/01-demo/.physgo-status.json");
	assert.deepEqual(receipt.result.deficiencies, deficiencies);
	const after = snapshotTree(f.cwd);
	const reopened = await f.open();
	assert.ok((await reopened.runtime.executeTool("workflow_apply", { op: "save_content", savePlan: plan })).isError);
	assert.deepEqual(snapshotTree(f.cwd), after);
});

test("Repository ledger checks absence, changes during confirmation and links before either write path", async (t) => {
	const f = await existingSave(t);
	const ledger = join(f.base, "DEFICIENCIES.md");
	const status = readFileSync(f.status);
	const save = () => f.apply({ ...f.savePlan, deficiencies: [deficiency] });
	const add = () => f.exec("workflow_apply", { op: "deficiency_add", ...deficiency });
	f.decision(() => {
		writeFileSync(ledger, "# changed\n");
		return true;
	});
	assert.ok((await save()).isError);
	assert.equal(readFileSync(ledger, "utf8"), "# changed\n");
	assert.deepEqual(readFileSync(f.status), status);
	f.decision(() => {
		writeFileSync(ledger, "# changed again\n");
		return true;
	});
	assert.ok((await add()).isError);
	assert.equal(readFileSync(ledger, "utf8"), "# changed again\n");
	assert.ok(!existsSync(join(f.base, ".save-backups")));
	unlinkSync(ledger);
	symlinkSync(f.context, ledger);
	const before = snapshotTree(f.cwd);
	f.decision(() => true);
	assert.ok((await add()).isError);
	assert.ok((await save()).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
});

test(
	"Chat in an existing project uses parent approval and workflow_apply, with free direct project edits",
	{ timeout: 12000 },
	async (t) => {
		const f = await existingSave(t);
		const workerEntry = join(f.root, "chat.mjs");
		writeFileSync(
			workerEntry,
			`
 import { InMemoryCredentialStore, InMemoryModelsStore, fauxAssistantMessage, fauxProvider } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
 import { ModelRuntime } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))};
 import { createWorkerRuntime,runSubagentWorker } from ${JSON.stringify(import.meta.resolve("../src/subagent-worker.ts"))};
 const runtime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsStore:new InMemoryModelsStore(),modelsPath:null,allowModelNetwork:false});
 const faux=fauxProvider({models:[{id:"test",contextWindow:128000,maxTokens:4096}]});
 faux.setResponses([()=>fauxAssistantMessage("done")]);runtime.registerNativeProvider(faux.provider);
 runSubagentWorker({createRuntime:async(req,_,permissions)=>{
 const host=await createWorkerRuntime(req,runtime,permissions);
 const execute=host.runtime.executeTool.bind(host.runtime);
 const localWrite=await execute("write",{path:"PhysGo/overleaf.json",content:"{}"});
 const ordinary=await execute("write",{path:"note.txt",content:"saved"});
 const denied=await execute("workflow_apply",{op:"result_add",id:"R-denied",description:"discard",phase:"01"});
 const result=await execute("workflow_apply",{op:"result_add",id:"R-chat",description:"Mesh unstable",phase:"01"});
 const {writeFileSync}=await import("node:fs");
 writeFileSync("observation.json",JSON.stringify({tools:host.runtime.activeToolNames,localWrite,ordinary,denied,result}));
 return host;
 }});
`,
		);
		const gates: string[] = [];
		const { homeDir, agentDir, tmpDir, env } = f.hostOptions;
		const host = createSubagentProcessHost({
			agentDir,
			workspace: f.cwd,
			homeDir,
			tmpDir,
			env: { ...env, PATH: "/usr/bin:/bin" },
			workerEntry,
			workerRuntime: { workflow: "local" },
			approvalPort: {
				async requestApproval(r) {
					gates.push(r.title);
					return { requestId: r.requestId, status: "approved" };
				},
			},
			decisionPort: {
				async request(r) {
					gates.push([r.title, r.body].join("\n"));
					return { requestId: r.requestId, action: gates.length === 1 ? "deny" : "approve" };
				},
			},
		});
		t.after(() => host.shutdown?.());
		const done = Promise.withResolvers<string>();
		host.onEvent?.((e) => {
			if (e.type === "status" && e.status !== "running") done.resolve(e.summary ?? e.status);
		});
		const task = "Record mesh result";
		await host.spawn({
			alias: "discuss-1",
			role: "discuss",
			systemPrompt: "Chat",
			task,
			taskMode: "evidence",
			contextMode: "clean",
			payload: buildContextPayload({ mode: "clean", task }),
			route: { provider: "faux", model: "test", thinking: "off" },
			parentSessionId: "parent",
			parentGeneration: 1,
		});
		const end = await done.promise;
		const file = join(f.cwd, "observation.json");
		assert.ok(existsSync(file), end);
		const data = JSON.parse(readFileSync(file, "utf8"));
		assert.ok(data.tools.includes("workflow_apply"), JSON.stringify(data));
		assert.ok(data.tools.includes("session_search") && !data.tools.includes("subagent"));
		assert.ok(!data.localWrite.isError, JSON.stringify(data.localWrite));
		assert.equal(readFileSync(join(f.cwd, "PhysGo/overleaf.json"), "utf8"), "{}");
		assert.equal(readFileSync(join(f.cwd, "note.txt"), "utf8"), "saved");
		assert.ok(!data.result.isError, JSON.stringify(data.result));
		assert.equal(data.denied.isError, true);
		assert.doesNotMatch(readFileSync(f.state, "utf8"), /R-denied/);
		assert.equal(gates.length, 2);
		assert.match(gates[0]!, /Chat #1[\s\S]*discard/);
		assert.match(gates[1]!, /Mesh unstable/);
		assert.match(readFileSync(f.state, "utf8"), /R-chat/);
	},
);

test("Repository result_add and result_persist share the state writer and keep verification independent of acceptance", async (t) => {
	const f = await existingSave(t);
	const status = readFileSync(f.status);
	const payload = {
		op: "result_add",
		id: "R-temp",
		description: "Mesh unstable",
		phase: "01",
		units: "eV",
		validity: "k>0",
		equation: "k=2",
	};
	const apply = (input: object) => f.exec("workflow_apply", input);
	const persist = { op: "result_persist", id: payload.id };
	const before = snapshotTree(f.cwd);
	f.decision(() => false);
	assert.ok((await apply(payload)).isError);
	assert.match(f.trace.at(-1)!, /Mesh unstable/);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => true);
	for (const bad of [
		persist,
		{ ...payload, phase: "99" },
		{ ...payload, id: "../x" },
		{ ...payload, phase: "1\n#" },
		{ ...payload, verified: "true" },
		{ ...payload, accepted: true },
	]) {
		assert.ok((await apply(bad)).isError, JSON.stringify(bad));
	}
	assert.deepEqual(snapshotTree(f.cwd), before);
	const saved = await apply(payload);
	assert.ok(!saved.isError, JSON.stringify(saved.details));
	assert.partialDeepStrictEqual(saved.details, {
		result: { added: { id: "R-temp", verified: false }, result_count: 1, mirror_sync_pending: false },
	});
	const mirror = readFileSync(f.mirror, "utf8");
	assert.match(mirror, /R-temp/);
	const after = snapshotTree(f.cwd);
	assert.ok((await apply(payload)).isError);
	assert.ok((await apply({ ...persist, description: "wrong" })).isError);
	assert.deepEqual(snapshotTree(f.cwd), after);
	const reopened = await f.open();
	const verified = await reopened.runtime.executeTool("workflow_apply", persist);
	assert.ok(!verified.isError, JSON.stringify(verified.details));
	assert.match(f.trace.at(-1)!, /Mesh unstable/);
	assert.partialDeepStrictEqual(verified.details, {
		result: { verified: true, persisted: { id: "R-temp", verified: true } },
	});
	assert.partialDeepStrictEqual((await f.exec("workflow_read", { op: "result_show", resultId: "R-temp" })).details, {
		result: { result: { verified: true, units: "eV", equation: "k=2" } },
	});
	assert.equal(readFileSync(f.mirror, "utf8"), mirror);
	assert.deepEqual(readFileSync(f.status), status);
	const verifiedTree = snapshotTree(f.cwd);
	assert.ok(!(await apply(persist)).isError);
	assert.deepEqual(snapshotTree(f.cwd), verifiedTree);
});

test("Repository convention_set protects handwritten text, shows replacements and rechecks both mirrors", async (t) => {
	const f = await existingSave(t);
	const path = join(f.base, "CONVENTIONS.md");
	const original =
		"# Conventions\n\n## Convention Lock\n\n- note: handwritten\n- natural_units: c=1\n\n## Notes\n- natural_units: keep\n";
	writeFileSync(path, original);
	const set = (patch: object = {}) =>
		f.exec("workflow_apply", { op: "convention_set", key: "natural_units", value: "c=2", ...patch });
	const before = snapshotTree(f.cwd);
	for (const bad of [
		{ key: "../a" },
		{ key: "__proto__" },
		{ key: "custom_conventions" },
		{ key: "constructor" },
		{ value: "ok\n- nope" },
		{ id: "R1" },
	])
		assert.ok((await set(bad)).isError, JSON.stringify(bad));
	f.decision(() => false);
	assert.ok((await set()).isError);
	assert.match(f.trace.at(-1)!, /c=1/);
	assert.match(f.trace.at(-1)!, /c=2/);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => {
		writeFileSync(path, `${original}# new\n`);
		return true;
	});
	assert.ok((await set()).isError);
	assert.equal(readFileSync(path, "utf8"), `${original}# new\n`);
	f.decision(() => true);
	const saved = await set();
	assert.ok(!saved.isError, JSON.stringify(saved.details));
	assert.equal(readFileSync(path, "utf8"), `${original.replace("c=1", "c=2")}# new\n`);
	assert.partialDeepStrictEqual((await f.exec("workflow_read", { op: "conventions" })).details, {
		result: { locked: { natural_units: "c=2" } },
	});
	const current = readFileSync(path, "utf8");
	writeFileSync(path, current.replace("c=2", "old"));
	const stale = snapshotTree(f.cwd);
	assert.ok((await set({ value: "c=3" })).isError);
	assert.deepEqual(snapshotTree(f.cwd), stale);
});

test("Repository writes reject invalidated target phases, stale state and duplicate convention sections", async (t) => {
	const f = await existingSave(t);
	const state = readFileSync(f.state, "utf8");
	const result = { op: "result_add", id: "R-1", description: "first", phase: "01" };
	const apply = (input: object) => f.exec("workflow_apply", input);
	const meta = join(f.phase, ".physgo-phase.json");
	f.decision(() => {
		writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), archived: true }));
		return true;
	});
	assert.ok((await apply(result)).isError);
	assert.ok(JSON.parse(readFileSync(meta, "utf8")).archived);
	f.decision(() => true);
	assert.ok((await apply(result)).isError);
	assert.equal(readFileSync(f.state, "utf8"), state);
	const convention = { op: "convention_set", key: "fourier_convention", value: "exp(-ikx)" };
	f.decision(() => {
		writeFileSync(f.mirror, stateMirror.replace("Paused", "Done"));
		return true;
	});
	assert.ok((await apply(convention)).isError);
	assert.equal(readFileSync(f.state, "utf8"), state);
	writeFileSync(f.mirror, stateMirror);
	f.decision(() => true);
	assert.ok(!(await apply(convention)).isError);
	const path = join(f.base, "CONVENTIONS.md");
	assert.match(
		readFileSync(path, "utf8"),
		/## Convention Lock\n- natural_units: c=1\n- fourier_convention: exp\(-ikx\)/,
	);
	writeFileSync(path, `${readFileSync(path, "utf8")}## Convention Lock\n`);
	const before = snapshotTree(f.cwd);
	assert.ok((await apply({ ...convention, value: "new" })).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
});

test("Repository handoff omitting resumeFile follows the gateway default while preserving unrelated continuation fields", async (t) => {
	const f = await existingSave(t);
	const { phase, preconditions } = f.savePlan;
	const request = { phase, preconditions, state: { recordSession: { stoppedAt: "Observe again" } } };
	const response = await f.apply(request);
	assert.ok(!response.isError, JSON.stringify(response.details));
	assert.partialDeepStrictEqual(JSON.parse(readFileSync(f.state, "utf8")), {
		continuation: { schema_version: 1, handoff: { stopped_at: "Observe again", resume_file: "PhysGo/CONTEXT.md" } },
	});
	assert.match(f.trace.at(-1)!, /PhysGo\/CONTEXT\.md/);
});

const sampleContract = {
	schema_version: 1,
	scope: { question: "How stable?", in_scope: ["mesh"] },
	claims: [{ id: "C1", statement: "Grid converges", deliverables: ["D1"], acceptance_tests: ["T1"] }],
	deliverables: [{ id: "D1", path: "work/report.md" }],
	acceptance_tests: [{ id: "T1" }],
};
test("Repository contract_validate separates draft from final and contract_set requires the same bytes on confirmation", async (t) => {
	const f = await existingSave(t);
	const path = "study-contract.json";
	const file = join(f.cwd, path);
	const check = (mode: string) => f.exec("workflow_read", { op: "contract_validate", path, mode });
	const set = (args: object = {}) => f.exec("workflow_apply", { op: "contract_set", path, ...args });
	const bad = {
		...sampleContract,
		deliverables: [
			{ id: "D2", path: "../elsewhere" },
			{ id: "D2", path: "doc.md" },
		],
	};
	writeFileSync(file, JSON.stringify(bad));
	const before = snapshotTree(f.cwd);
	const draft = await check("draft");
	assert.partialDeepStrictEqual(draft.details, { readOnly: true, result: { valid: true, errors: [], mode: "draft" } });
	const final = await check("final");
	assert.partialDeepStrictEqual(final.details, {
		readOnly: true,
		result: { valid: false, warnings: [], mode: "final" },
	});
	const issues = JSON.parse(JSON.stringify(final.details)).result.errors;
	assert.deepEqual(issues, [
		"duplicate deliverable id: 'D2'",
		"claim 'C1' dangling deliverable ref: 'D1'",
		"deliverable 'D2' unsafe path: '../elsewhere'（绝对路径/.. 逃逸）",
	]);
	assert.deepEqual(JSON.parse(JSON.stringify(draft.details)).result.warnings, issues);
	assert.ok((await set()).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
	writeFileSync(file, JSON.stringify(sampleContract));
	const fresh = snapshotTree(f.cwd);
	f.decision(() => false);
	assert.ok((await set()).isError);
	assert.match(f.trace.at(-1)!, /Grid converges/);
	assert.deepEqual(snapshotTree(f.cwd), fresh);
	f.decision(() => {
		writeFileSync(file, JSON.stringify(bad));
		return true;
	});
	assert.ok((await set()).isError);
	writeFileSync(file, JSON.stringify(sampleContract));
	assert.deepEqual(snapshotTree(f.cwd), fresh);
	f.decision(() => true);
	const saved = await set({ contractMode: "final" });
	assert.ok(!saved.isError, JSON.stringify(saved.details));
	assert.partialDeepStrictEqual(saved.details, {
		result: { ok: true, set: true, schema_version: 1, validation: { valid: true, mode: "final", warnings: [] } },
	});
	assert.deepEqual(JSON.parse(readFileSync(f.state, "utf8")).project_contract, sampleContract);
	const reopened = await f.open();
	const summary = await reopened.runtime.executeTool("workflow_read", { op: "contract_summary" });
	assert.partialDeepStrictEqual(summary.details, {
		result: {
			exists: true,
			claim_count: 1,
			claims: [{ claim_id: "C1", complete: true, deliverables_covered: ["D1"], acceptance_tests_covered: ["T1"] }],
		},
	});
});
test("Repository contract paths and validation never bypass the authorized project or import a hidden approval", async (t) => {
	const f = await existingSave(t);
	const path = "contract.json";
	const a = join(f.cwd, path);
	writeFileSync(a, JSON.stringify({ ...sampleContract, approvalToken: "forged" }));
	symlinkSync(a, join(f.cwd, "linked.json"));
	const before = snapshotTree(f.cwd);
	for (const name of [
		"../outside.json",
		"/tmp/abs.json",
		"linked.json",
		".secret.json",
		"auth.json",
		"PhysGo/state.json",
	]) {
		assert.ok((await f.exec("workflow_read", { op: "contract_validate", path: name })).isError, name);
		assert.ok((await f.exec("workflow_apply", { op: "contract_set", path: name })).isError, name);
	}
	assert.ok((await f.exec("workflow_apply", { op: "contract_set", path })).isError);
	assert.ok((await f.exec("workflow_read", { op: "contract_summary", phase: "01" })).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
	writeFileSync(a, '{"scope":{},"scope":{"question":"a","in_scope":["b"]}}');
	assert.ok((await f.exec("workflow_apply", { op: "contract_set", path })).isError);
});

test("Existing phase transaction adds one standard phase and binds type changes and UID reads across restart", async (t) => {
	const f = await existingSave(t);
	const road = join(f.base, "ROADMAP.md");
	writeFileSync(road, "# Roadmap\n## Phase 1: Demo\n\n");
	const add = {
		op: "phase_add",
		description: "Grid refinement",
		phaseType: "derivation",
		subtypes: ["general", "computation", "general"],
	};
	const before = snapshotTree(f.cwd);
	f.decision(() => false);
	assert.equal((await f.exec("workflow_apply", add)).isError, true);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => true);
	const done = await f.exec("workflow_apply", add);
	assert.ok(!done.isError, JSON.stringify(done.details));
	assert.partialDeepStrictEqual(done.details, {
		outcome: "committed",
		result: { name: "Grid refinement", padded: "02", roadmap_updated: true },
	});
	const dir = join(f.base, "phases/02-grid-refinement");
	const meta = () => JSON.parse(readFileSync(join(dir, ".physgo-phase.json"), "utf8"));
	assert.deepEqual(meta().subtypes, ["computation", "general"]);
	const uid = meta().phase_id;
	assert.match(uid, /^p-[a-f0-9]{8}$/);
	for (const sub of ["docs", "work"]) assert.ok(existsSync(join(dir, sub)));
	assert.match(readFileSync(road, "utf8"), /## Phase 2: Grid refinement\n/);
	assert.match(readFileSync(f.mirror, "utf8"), /\*\*Total Phases:\*\* 2\n/);
	assert.deepEqual(JSON.parse(readFileSync(f.state, "utf8")).position.current_phase, "01");
	const next = await f.open();
	const exec = next.runtime.executeTool.bind(next.runtime);
	for (const query of ["2", uid])
		assert.partialDeepStrictEqual((await exec("workflow_read", { op: "phase_resolve", query })).details, {
			result: {
				query,
				mode: "standard",
				phase_number: "02",
				phase_id: uid,
				directory: "PhysGo/phases/02-grid-refinement",
			},
		});
	const set = { op: "phase_set_type", phase: "2", phaseType: "literature" };
	const updated = await exec("workflow_apply", set);
	assert.partialDeepStrictEqual(updated.details, {
		outcome: "committed",
		result: { requires_rebase: false, primary_type: "literature" },
	});
	assert.deepEqual(meta(), { schema_version: 1, primary_type: "literature", subtypes: [], phase_id: uid });
	writeFileSync(join(dir, "02-PLAN.md"), "# Plan\n");
	assert.partialDeepStrictEqual((await exec("workflow_apply", { ...set, phaseType: "general" })).details, {
		outcome: "committed",
		result: { requires_rebase: true },
	});
	writeFileSync(join(dir, "02-CONTEXT.md"), "work");
	const checkpoint = snapshotTree(f.cwd);
	for (const input of [
		set,
		{ ...set, force: true },
		{ ...add, phaseType: "oops" },
		{ ...add, subtypes: ["derivation"] },
		{ ...add, description: "x\n## Phase 44: fake" },
	])
		assert.equal((await exec("workflow_apply", input)).isError, true, JSON.stringify(input));
	assert.deepEqual(snapshotTree(f.cwd), checkpoint);
});
test("Existing phase transaction reserves roadmap decimals and mirrors insertion and free focus", async (t) => {
	const f = await existingSave(t);
	const road = join(f.base, "ROADMAP.md");
	writeFileSync(road, "# Roadmap\n### Phase 01: Demo\n\n### Phase 01.2: Reserved\n");
	const state = JSON.parse(readFileSync(f.state, "utf8"));
	state.position.current_plan = null;
	writeFileSync(f.state, JSON.stringify(state));
	writeFileSync(f.mirror, stateMirror.replace("Plan:** 01-02", "Plan:** none"));
	const op = { op: "phase_insert", after: "1", phaseType: "general", description: "插入" };
	assert.partialDeepStrictEqual((await f.exec("workflow_read", { op: "phase_next_decimal", phase: "1" })).details, {
		result: { after_phase: "01", next_decimal: "01.3" },
	});
	assert.partialDeepStrictEqual((await f.exec("workflow_apply", op)).details, {
		outcome: "committed",
		result: { phase_number: "01.3", after_phase: "01" },
	});
	assert.match(readFileSync(road, "utf8"), /### Phase 01\.3: 插入 \(INSERTED\)/);
	assert.match(
		readFileSync(f.mirror, "utf8"),
		/\*\*Current Phase:\*\* 01\.3\n\*\*Current Phase Name:\*\* 插入\n\*\*Total Phases:\*\* 2/,
	);
	const next = await f.open();
	const exec = next.runtime.executeTool.bind(next.runtime);
	assert.partialDeepStrictEqual((await exec("workflow_read", { op: "phase_next_decimal", phase: "01.3" })).details, {
		result: { next_decimal: "01.3.1" },
	});
	const checkpoint = readFileSync(road, "utf8");
	writeFileSync(join(f.base, "PROJECT.md"), "# Ising model\n\n- mode: free\n");
	assert.partialDeepStrictEqual(
		(await exec("workflow_apply", { op: "phase_add", phaseType: "general", description: "自由" })).details,
		{ outcome: "committed", result: { mode: "free", phase_number: "02", roadmap_updated: false } },
	);
	assert.equal(readFileSync(road, "utf8"), checkpoint);
	assert.equal(JSON.parse(readFileSync(f.state, "utf8")).position.current_phase, "02");
	assert.match(readFileSync(f.mirror, "utf8"), /\*\*Current Phase Name:\*\* 自由\n\*\*Total Phases:\*\* 3/);
});
test("Existing phase transaction rejects stale approvals, archive and pending restart conflicts", async (t) => {
	const f = await existingSave(t);
	const road = join(f.base, "ROADMAP.md");
	writeFileSync(road, "# Roadmap\n### Phase 01: Demo\n");
	const add = { op: "phase_add", description: "New phase", phaseType: "general" };
	const dir = join(f.base, "phases/02-new-phase");
	for (const file of [road, f.mirror, join(f.phase, ".physgo-phase.json")]) {
		const before = readFileSync(file, "utf8");
		f.decision(() => {
			writeFileSync(file, `${before}\n`);
			return true;
		});
		assert.partialDeepStrictEqual((await f.exec("workflow_apply", add)).details, {
			outcome: "not_committed",
			error: { code: "CONFLICT" },
		});
		assert.equal(existsSync(dir), false);
		writeFileSync(file, before);
	}
	f.decision(() => true);
	const state = JSON.parse(readFileSync(f.state, "utf8"));
	writeFileSync(f.state, JSON.stringify({ ...state, archived_phases: { "02": {} } }));
	assert.equal((await f.exec("workflow_apply", add)).isError, true);
	assert.equal(existsSync(dir), false);
	writeFileSync(f.state, JSON.stringify(state));
	const backups = join(f.base, ".plan-backups");
	mkdirSync(backups, { recursive: true });
	writeFileSync(join(backups, "pending.json"), '{"op":"phase_add"}');
	const before = snapshotTree(f.cwd);
	const next = await f.open();
	const pending = await next.runtime.executeTool("workflow_apply", add).catch(() => null);
	assert.ok(!pending || pending.isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
});

test("Existing phase transaction rejects ambiguous modes and missing decimal parent before review", async (t) => {
	const f = await existingSave(t);
	const project = join(f.base, "PROJECT.md");
	writeFileSync(join(f.base, "ROADMAP.md"), "# Roadmap\n### Phase 01: Demo\n");
	const add = { op: "phase_add", description: "Refine", phaseType: "general" };
	const insert = { ...add, op: "phase_insert", after: "99" };
	for (const [modes, input] of [
		["- mode: free\n- mode: standard", add],
		["- mode: free\n- mode: free", add],
		["- mode: unknown", add],
		["- mode: free", insert],
		["- mode: standard", insert],
	] as const) {
		writeFileSync(project, `# Project\n${modes}\n`);
		const before = snapshotTree(f.cwd);
		const answers = f.trace.filter((s) => s !== "grant").length;
		const result = await f.exec("workflow_apply", input);
		assert.equal(result.isError, true, JSON.stringify(result.details));
		assert.equal(f.trace.filter((s) => s !== "grant").length, answers);
		assert.deepEqual(snapshotTree(f.cwd), before);
	}
});
test("Bundled owner rejects phase id assignment when confirmation concurrently adds an empty phase", async (t) => {
	const f = await setup(t);
	const meta = join(f.phase, ".physgo-phase.json");
	const missing = JSON.parse(readFileSync(meta, "utf8"));
	delete missing.phase_id;
	writeFileSync(meta, JSON.stringify(missing));
	const metaBefore = readFileSync(meta);
	const read = async (op: string, fields: Record<string, unknown> = {}) => {
		const reply = await f.exec("workflow_read", { op, ...fields });
		assert.ok(!reply.isError, JSON.stringify(reply.details));
		return (reply.details as { result: Record<string, unknown> }).result;
	};
	const preview = await read("phase_assign_id_preview", { phase: "01" });
	assert.equal(preview.ok, true, JSON.stringify(preview));
	assert.equal(typeof preview.preview_id, "string", JSON.stringify(preview));
	const input = { op: "phase_assign_id_apply", phase: "01", previewId: preview.preview_id };
	f.decision(() => {
		mkdirSync(join(f.base, "phases", "02-empty"), { recursive: true });
		return true;
	});
	const failed = await f.exec("workflow_apply", input);
	assert.equal(failed.isError, true, JSON.stringify(failed.details));
	assert.deepEqual(readFileSync(meta), metaBefore);
	assert.equal(existsSync(join(f.base, "phases", "02-empty")), true);
});
test("Bundled owner runs only against an isolated project and publishes a confirmed phase identity once", async (t) => {
	const f = await setup(t);
	const meta = join(f.phase, ".physgo-phase.json");
	const missing = JSON.parse(readFileSync(meta, "utf8"));
	delete missing.phase_id;
	writeFileSync(meta, JSON.stringify(missing));
	const before = snapshotTree(f.base);
	const read = async (op: string, fields: Record<string, unknown> = {}) => {
		const reply = await f.exec("workflow_read", { op, ...fields });
		assert.ok(!reply.isError, JSON.stringify(reply.details));
		return (reply.details as { result: Record<string, unknown> }).result;
	};
	await read("archive_list");
	await read("roadmap_analyze");
	const preview = await read("phase_assign_id_preview", { phase: "01" });
	assert.equal(preview.ok, true, JSON.stringify(preview));
	assert.equal(typeof preview.preview_id, "string", JSON.stringify(preview));
	assert.deepEqual(snapshotTree(f.base), before);
	const input = { op: "phase_assign_id_apply", phase: "01", previewId: preview.preview_id };
	f.decision(() => false);
	const denied = await f.exec("workflow_apply", input);
	assert.match(JSON.stringify(denied.details), /USER_CANCELLED/);
	assert.deepEqual(snapshotTree(f.base), before);
	f.decision(() => true);
	const done = await f.exec("workflow_apply", input);
	assert.equal((done.details as { outcome: string }).outcome, "committed", JSON.stringify(done.details));
	assert.match(readFileSync(join(f.phase, ".physgo-phase.json"), "utf8"), /phase_id/);
	const committed = snapshotTree(f.base);
	const repeat = await f.exec("workflow_apply", input);
	assert.ok(repeat.isError);
	assert.deepEqual(snapshotTree(f.base), committed);
	const archive = await read("archive_list");
	symlinkSync(f.state, join(f.base, "link"));
	assert.deepEqual(await read("archive_list"), archive);
	// A link inside the archive is required input, unlike an unrelated root entry.
	mkdirSync(join(f.base, "archived"), { recursive: true });
	symlinkSync(f.state, join(f.base, "archived", "link"));
	const linked = snapshotTree(f.base);
	assert.ok((await f.exec("workflow_read", { op: "archive_list" })).isError);
	assert.deepEqual(snapshotTree(f.base), linked);
});
test("Existing project docs bind exact previews to the current session and verify publication", async (t) => {
	const f = await setup(t);
	const path = "PhysGo/NOTES.md",
		operationPath = "op.json";
	const notes = join(f.cwd, path);
	const original = "# Synthetic Notes\n\n## Beta\n\nREPLACE_TARGET appears exactly here once.\n";
	writeFileSync(notes, original);
	writeFileSync(
		join(f.cwd, operationPath),
		JSON.stringify({
			schema_version: 1,
			file: path,
			operation: "replace_text",
			old_text: "REPLACE_TARGET",
			new_text: "REPLACE_DONE",
		}),
	);
	const before = snapshotTree(f.cwd);
	const preview = await f.exec("workflow_read", { op: "docs_preview", path, operationPath });
	const candidate = (preview.details as { result: { preview_id: string; base_sha256: string } }).result;
	assert.ok(candidate?.preview_id, JSON.stringify(preview.details));
	assert.deepEqual(snapshotTree(f.cwd), before);
	const input = {
		op: "docs_apply",
		previewId: candidate.preview_id,
		expectedSha256: candidate.base_sha256,
		approvalQuote: "Approve this exact text change.",
	};
	const other = await f.open();
	assert.equal((await other.runtime.executeTool("workflow_apply", input)).isError, true);
	assert.equal((await f.exec("workflow_apply", { ...input, expectedSha256: "0".repeat(64) })).isError, true);
	f.decision(() => false);
	const cancelled = await f.exec("workflow_apply", input);
	assert.match(JSON.stringify(cancelled.details), /USER_CANCELLED/);
	assert.deepEqual(snapshotTree(f.cwd), before);
	assert.match(f.trace.at(-1)!, /REPLACE_TARGET[\s\S]*REPLACE_DONE/);
	f.decision(() => true);
	const response = await f.exec("workflow_apply", input);
	assert.equal(!!response.isError, false, JSON.stringify(response.details));
	const backup = (response.details as { result: { backups: string[] } }).result.backups[0];
	assert.equal(readFileSync(join(f.cwd, backup), "utf8"), original);
	assert.equal(readFileSync(notes, "utf8"), original.replace("REPLACE_TARGET", "REPLACE_DONE"));
	const after = snapshotTree(f.cwd);
	assert.equal((await f.exec("workflow_apply", input)).isError, true);
	assert.deepEqual(snapshotTree(f.cwd), after);
});

import { serverApprovalFixture } from "./fixtures/repository-approval.ts";

test("Existing project server approval uses a session preview and only records a local ledger", async (t) => {
	const f = await setup(t);
	const fixture = serverApprovalFixture(f.cwd);
	const before = snapshotTree(f.cwd);
	const preview = await f.exec("workflow_read", fixture.plan);
	const plan = (preview.details as { result: { plan_sha256: string; plan_id: string } }).result;
	assert.ok(plan?.plan_sha256, JSON.stringify(preview.details));
	const input = fixture.approve(plan.plan_sha256);
	const other = await f.open();
	assert.equal((await other.runtime.executeTool("workflow_apply", input)).isError, true);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => false);
	const cancel = await f.exec("workflow_apply", input);
	assert.match(JSON.stringify(cancel.details), /USER_CANCELLED/);
	assert.match(f.trace.at(-1)!, /Local approval record only[\s\S]*stage-01/);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => true);
	const result = await f.exec("workflow_apply", input);
	assert.equal(!!result.isError, false, JSON.stringify(result.details));
	const files = fixture.files(plan.plan_id);
	for (const file of [files.plan, files.approval, fixture.ledger])
		assert.ok(readFileSync(file, "utf8").includes(plan.plan_sha256), file);
	const after = snapshotTree(f.cwd);
	assert.equal((await f.exec("workflow_apply", input)).isError, true);
	assert.deepEqual(snapshotTree(f.cwd), after);
});
test("Existing project ignore applies the original managed block only to the approved file", async (t) => {
	const f = await setup(t);
	const file = join(f.cwd, ".gitignore"),
		old = "my-own-output/\n";
	writeFileSync(file, old);
	const read = async () => {
		const r = await f.exec("workflow_read", { op: "project_ignore_preview" });
		const preview = (r.details as { result: { preview_id: string } }).result;
		assert.ok(preview?.preview_id, JSON.stringify(r.details));
		return { op: "project_ensure_ignore", previewId: preview.preview_id };
	};
	const input = await read();
	const before = snapshotTree(f.cwd);
	f.decision(() => false);
	const denied = await f.exec("workflow_apply", input);
	assert.match(JSON.stringify(denied.details), /USER_CANCELLED/);
	assert.deepEqual(snapshotTree(f.cwd), before);
	f.decision(() => {
		writeFileSync(file, old + "changed\n");
		return true;
	});
	assert.equal((await f.exec("workflow_apply", input)).isError, true);
	assert.equal(readFileSync(file, "utf8"), old + "changed\n");
	f.decision(() => true);
	assert.equal((await f.exec("workflow_apply", input)).isError, true);
	const fresh = await read();
	assert.equal((await f.exec("workflow_apply", { ...fresh, path: "unused" })).isError, true);
	const result = await f.exec("workflow_apply", fresh);
	assert.equal(!!result.isError, false, JSON.stringify(result.details));
	const actual = readFileSync(file, "utf8");
	assert.ok(actual.startsWith(old + "changed\n") && actual.includes("PhysGo"));
	const after = snapshotTree(f.cwd);
	const unchanged = await f.exec("workflow_apply", await read());
	assert.equal(!!unchanged.isError, false, JSON.stringify(unchanged.details));
	assert.deepEqual(snapshotTree(f.cwd), after);
	assert.equal(existsSync(join(f.cwd, ".git")), false);
});

import { archiveFixture, recycleFixture } from "./fixtures/repository-archive.ts";

test("Existing project archive checks the preview and commits a verifiable package", async (t) => {
	const f = await existingSave(t),
		x = archiveFixture(f.cwd);
	const plan = async () => {
		const r = await f.exec("workflow_read", x.plan);
		const p = (r.details as { result: { planSha256: string; targetPackage: string } }).result;
		assert.ok(p?.planSha256, JSON.stringify(r.details));
		return p;
	};
	const first = await plan();
	const before = snapshotTree(f.cwd);
	assert.ok((await f.exec("workflow_apply", { ...x.apply(first.planSha256), phase: "01" })).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
	const p = await plan();
	f.decision(() => false);
	const denied = await f.exec("workflow_apply", x.apply(p.planSha256));
	assert.match(JSON.stringify(denied.details), /USER_CANCELLED/);
	assert.deepEqual(snapshotTree(f.cwd), before);
	const ready = await plan();
	f.decision(() => true);
	const result = await f.exec("workflow_apply", x.apply(ready.planSha256));
	assert.equal(!!result.isError, false, JSON.stringify(result.details));
	assert.ok(existsSync(join(f.base, "archived", ready.targetPackage, "MANIFEST.json")));
	const after = snapshotTree(f.cwd);
	assert.ok((await f.exec("workflow_apply", x.apply(ready.planSha256))).isError);
	assert.deepEqual(snapshotTree(f.cwd), after);
	const verify = await f.exec("workflow_read", { op: "archive_verify", packageId: ready.targetPackage, deep: true });
	assert.equal(!!verify.isError, false, JSON.stringify(verify.details));
	assert.doesNotMatch(JSON.stringify(verify.details), /"ok":false/);
});
test("Existing project recycle retains files and refuses stale approvals and purge", async (t) => {
	const f = await existingSave(t),
		x = recycleFixture(f.cwd);
	assert.ok((await f.exec("workflow_apply", { ...x.remove, purge: true })).isError);
	f.decision(() => {
		writeFileSync(x.note, "keep me");
		return true;
	});
	const stale = await f.exec("workflow_apply", x.remove);
	assert.equal(!!stale.isError, true);
	assert.equal(readFileSync(x.note, "utf8"), "keep me");
	f.decision(() => true);
	const r = await f.exec("workflow_apply", x.remove);
	assert.equal(!!r.isError, false, JSON.stringify(r.details));
	assert.equal(existsSync(x.dir), false);
	const p = (r.details as { result: { archived_to: string } }).result.archived_to;
	assert.match(p, /^PhysGo\/archived\/removed\/02-recycle-/);
	assert.equal(readFileSync(join(f.cwd, p, "work", "note.txt"), "utf8"), "keep me");
	assert.ok(existsSync(join(f.cwd, p, "docs")));
});
test("Existing project ignore can create the one approved file", async (t) => {
	const f = await setup(t);
	const r = await f.exec("workflow_read", { op: "project_ignore_preview" });
	const previewId = (r.details as { result: { preview_id: string } }).result.preview_id;
	f.decision(() => true);
	const result = await f.exec("workflow_apply", { op: "project_ensure_ignore", previewId });
	assert.equal(!!result.isError, false, JSON.stringify(result.details));
	assert.match(readFileSync(join(f.cwd, ".gitignore"), "utf8"), /PhysGo/);
});

test("Workflow guidance requires an active read tool before suggesting preflights", async (t) => {
	const f = await setup(t, "local", ["workflow_apply"]);
	assert.deepEqual(f.host.runtime.activeToolNames, ["workflow_apply"]);
	assert.match(f.host.runtime.systemPrompt, /enable workflow_read/);
	assert.doesNotMatch(f.host.runtime.systemPrompt, /workflow_read op=/);
	assert.deepEqual(f.trace, []);
});

for (const layout of ["native", "repository"] as const)
	test("Active memory archive and restore · " + layout, async (t) => {
		const repo = layout === "repository" ? await existingSave(t) : undefined;
		const fx = repo ?? makeFixture(t);
		const root = repo?.base ?? fx.projectRoot;
		const state = repo?.state ?? join(root, "state/state.json"),
			md = join(root, "STATE.md"),
			context = join(root, "CONTEXT.md");
		const plan = repo?.plan ?? join(root, "phases/01-energy/01-01-PLAN.md");
		const data = JSON.parse(readFileSync(state, "utf8"));
		const note = "queue snapshot for a finished run " + "finished task ".repeat(17) + "complete";
		const row = "- 2026-12-27: " + note;
		const id = repo ? "R2" : "01:R2";
		const key = repo ? "R1" : "01:R1";
		if (repo) {
			data.selected_results = ["R1"];
			data.intermediate_results = [
				{ id: "R1", description: "stable" },
				{ id: "R2", description: note },
				{ id: "R3", description: "control" },
			];
			data.decisions = [
				{ entry_id: "D1", summary: "duplicate queue note" },
				{ entry_id: "D2", summary: "use scaling" },
			];
			data.ai_understanding = {
				summary: "bounds",
				refs: ["PhysGo/state.json#decisions[1]", "PhysGo/state.json#decisions[0]", "PhysGo/CONTEXT.md#L13"],
			};
			const bullet = (id: string, s: string) =>
				"- " + String.fromCharCode(96) + id + String.fromCharCode(96) + ": " + s;
			writeFileSync(
				md,
				stateMirror
					.replace(
						"## Intermediate Results",
						["## Intermediate Results", bullet("R1", "stable"), bullet("R2", note), bullet("R3", "control")].join(
							"\n",
						),
					)
					.replace("## Decisions", "## Decisions\n- duplicate queue note\n- use scaling"),
			);
			writeFileSync(context, readFileSync(context, "utf8") + row + "\n- 2026-12-28: 撤回旧读数，只用新校准\n");
		} else {
			data.workflow.nodes[0].results.push({ id: "R2", summary: note, status: "provisional", refs: [] });
			data.recentActivity.unshift({ at: data.updatedAt, kind: "note", summary: note });
			writeFileSync(
				context,
				readFileSync(context, "utf8").replace(
					"- 2026-12-27",
					"- " + data.updatedAt + " | note: " + note + "\n- 2026-12-27",
				),
			);
			const { renderStateMarkdown, upsertStateMarkdown } = await import(
				"../../features/workflow/src/engine/state-doc/index.ts"
			);
			writeFileSync(md, upsertStateMarkdown("handwritten\n", renderStateMarkdown(data)));
		}
		writeFileSync(state, JSON.stringify(data, null, 2) + "\n");
		let decide = () => true;
		repo?.decision(() => decide());
		const host =
			repo?.host ??
			(await createRuntimeHost({
				...fx.hostOptions,
				...optionalFeatures,
				workflow: "local",
				combined: true,
				productTools: true,
				approvalPort: {
					async requestApproval(r) {
						return { requestId: r.requestId, status: "approved" };
					},
				},
				decisionPort: {
					async request(r) {
						return { requestId: r.requestId, action: decide() ? "approve" : "deny" };
					},
				},
			}));
		if (!repo) t.after(() => host.dispose());
		const exec = host.runtime.executeTool.bind(host.runtime);
		const active = () => [state, md, context].map((p) => readFileSync(p, "utf8"));
		const original = active();
		const move = [
			{ id, kind: "operations", reason: "queue receipt superseded" },
			...(repo
				? [
						{ id: "D1", kind: "duplicate", reason: "raw receipt" },
						{ id: "context:13", kind: "operations", reason: "raw log", quote: row },
					]
				: [{ id: "activity:0", quote: note, kind: "operations", reason: "raw log" }]),
		];
		const archive = (ids = move) =>
			exec("workflow_apply", {
				op: "archive",
				payload: {
					action: "records",
					memory: {
						basis: "research question and mesh evidence",
						keep: "retain control and withdrawal",
						move: ids,
					},
				},
			});
		assert.ok((await archive([{ ...move[0], id: key }])).isError);
		const old = readFileSync(plan, "utf8");
		writeFileSync(plan, old + "\nRequires R2");
		assert.ok((await archive()).isError);
		writeFileSync(plan, old);
		let called = false;
		decide = () => {
			called = true;
			return false;
		};
		const denied = await archive();
		assert.ok(called, JSON.stringify(denied.details));
		assert.ok(denied.isError);
		decide = () => {
			writeFileSync(plan, old + "changed");
			return true;
		};
		assert.ok((await archive()).isError);
		writeFileSync(plan, old);
		assert.deepEqual(active(), original);
		decide = () => true;

		// Fail only the actual CONTEXT rename, after the snapshot has been published.
		const rename = fs.renameSync;
		let injected = false;
		try {
			fs.renameSync = (from, to) => {
				if (!injected && String(to) === context) {
					injected = true;
					throw Error("synthetic context publication failure");
				}
				rename(from, to);
			};
			syncBuiltinESMExports();
			const failed = await archive();
			assert.ok(injected);
			assert.ok(failed.isError);
		} finally {
			fs.renameSync = rename;
			syncBuiltinESMExports();
		}
		assert.deepEqual(active(), original);
		assert.ok(!existsSync(join(root, "archived", "ARCHIVE-LOG.jsonl")));

		if (repo) {
			// Stop on the active document rename before the publication count is updated.
			// The ordinary undo path cannot claim to have restored these bytes.
			try {
				fs.renameSync = (from, to) => {
					rename(from, to);
					if (String(to) === context) throw Error("unacknowledged publish");
				};
				syncBuiltinESMExports();
				assert.ok((await archive()).isError);
			} finally {
				fs.renameSync = rename;
				syncBuiltinESMExports();
			}
			assert.match(readSavedState(fx.cwd).message ?? "", /Interrupted save/);
			const restarted = await repo.open();
			const fixed = await restarted.runtime.executeTool("workflow_apply", { op: "save_recover" });
			assert.ok(!fixed.isError, JSON.stringify(fixed.details));
			assert.deepEqual(active(), original);
			assert.ok(!existsSync(join(root, "archived", "ARCHIVE-LOG.jsonl")));
		} else {
			const url = new URL("../../features/workflow/src/engine/recovery.ts", import.meta.url).href;
			const child = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					[
						"import {withRecovery} from " + JSON.stringify(url),
						'import {writeFileSync} from "node:fs"',
						"const options=JSON.parse(process.argv[1])",
						'await withRecovery(options,async()=>{writeFileSync(options.projectRoot+"/STATE.md",options.targets["STATE.md"]);process.exit(71)})',
					].join("\n"),
					JSON.stringify({
						projectRoot: root,
						sessionId: "memory",
						toolCallId: "save",
						digest: "sample",
						targets: { "STATE.md": "before state commit", "state/state.json": original[0] + " " },
					}),
				],
				{ encoding: "utf8" },
			);
			assert.equal(child.status, 71, child.stderr);
			assert.match(readSavedState(fx.cwd).message ?? "", /Interrupted save/);
			const fixed = await exec("workflow_apply", { op: "save_recover" });
			assert.ok(!fixed.isError, JSON.stringify(fixed.details));
			assert.deepEqual(active(), original);
			assert.ok((await exec("workflow_apply", { op: "save_recover" })).isError);
		}
		const saved = await archive();
		assert.ok(!saved.isError, JSON.stringify(saved.details));
		assert.doesNotMatch(active().join("\n"), /queue snapshot/);
		assert.match(active()[1], /handwritten/);
		if (repo) {
			const refs = JSON.parse(active()[0]).ai_understanding.refs;
			assert.equal(refs[0], "PhysGo/state.json#decisions[0]");
			const file = (ref: string) => readFileSync(join(fx.cwd, ref.split("#")[0]), "utf8");
			assert.equal(JSON.parse(file(refs[1])).decisions[0].entry_id, "D1");
			assert.equal(file(refs[2]).split("\n")[12], row);
			assert.match(active()[2], /撤回/);
		}
		assert.equal(readSavedState(fx.cwd).status, "ready");
		const archived = active();
		const bytes = (set: string[]) => Buffer.byteLength(set.join(""));
		t.diagnostic(layout + " active bytes " + bytes(original) + " -> " + bytes(archived));
		assert.ok(bytes(archived) < bytes(original));
		assert.ok((await archive()).isError);
		assert.deepEqual(active(), archived);
		const resume = await exec("workflow_read", { op: "resume", payload: {} });
		assert.ok(!resume.isError, JSON.stringify(resume.details));
		assert.doesNotMatch(JSON.stringify(resume.details), /queue snapshot/);
		const match = archived[1].match(/archived\/records\/([a-zA-Z0-9-]+)\/files\/(?:PhysGo\/)?([\w.-]+\.json)/);
		assert.ok(match);
		const indexFile = join(root, match[0]);
		assert.ok(readFileSync(indexFile, "utf8").includes(id));
		const packageId = repo ? "records/" + match[1] : "pkg-records-" + match[1];
		const verified = await exec(
			"workflow_read",
			repo
				? { op: "archive_verify", packageId, deep: true }
				: { op: "inspect", payload: { target: "archive", action: "verify", packageId } },
		);
		assert.ok(!verified.isError, JSON.stringify(verified.details));
		assert.doesNotMatch(JSON.stringify(verified.details), /"ok":false/);
		const restore = () => exec("workflow_apply", { op: "archive", payload: { action: "restore", packageId } });
		const index = readFileSync(indexFile, "utf8");
		writeFileSync(indexFile, index + " ");
		assert.ok((await restore()).isError);
		writeFileSync(indexFile, index);
		assert.deepEqual(active(), archived);
		const restored = await restore();
		assert.ok(!restored.isError, JSON.stringify(restored.details));
		assert.deepEqual(active().slice(1), original.slice(1));
		assert.deepEqual(
			JSON.parse(active()[0]).workflow ?? JSON.parse(active()[0]).intermediate_results,
			data.workflow ?? data.intermediate_results,
		);

		const rearchive = await archive();
		assert.ok(!rearchive.isError, JSON.stringify(rearchive.details));
		assert.equal(readSavedState(fx.cwd).archivedResultCount, 1);
		let next: Awaited<ReturnType<typeof exec>>;
		if (repo) {
			const current = await repo.view();
			const preconditions = { ...repo.savePlan.preconditions, stateDigest: current.preconditions.stateDigest };
			const reuse = await exec("workflow_apply", {
				op: "result_add",
				phase: "01",
				id: "R2",
				description: "reused result",
			});
			assert.ok(reuse.isError);
			next = await repo.apply({ ...repo.savePlan, preconditions });
		} else {
			next = await exec("workflow_apply", {
				op: "save",
				payload: {
					phaseId: "01",
					contextEntry: { kind: "note", summary: "fresh handoff" },
					records: [
						{ kind: "task", status: "withdrawn", summary: "old inference withdrawn", id: "inference" },
						...Array.from({ length: 7 }, (_, i) => ({
							kind: "background",
							status: "completed",
							summary: "finished queue job",
							id: "job-" + i,
						})),
					],
				},
			});
		}
		assert.ok(!next.isError, JSON.stringify(next.details));
		if (!repo) {
			const reopened = await exec("workflow_read", { op: "resume", payload: {} });
			assert.match(JSON.stringify(reopened.details), /"contextRecent":\["[^"]*old inference withdrawn/);
		}
		assert.doesNotMatch(active().join("\n"), /queue snapshot/);
		assert.match(active()[1], /Record history/);
		assert.equal(readSavedState(fx.cwd).archivedResultCount, 1);
		const subsequent = active();
		const last = subsequent[1].match(/archived\/records\/([a-zA-Z0-9-]+)/)![1];
		const rollback = await exec("workflow_apply", {
			op: "archive",
			payload: { action: "restore", packageId: (repo ? "records/" : "pkg-records-") + last },
		});
		assert.ok(rollback.isError);
		assert.deepEqual(active(), subsequent);
	});
