import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { openSync, withReadRoots, withWriteAccess } from "../src/engine/files.ts";
import { queryRepository, repositorySummary } from "../src/host/repository.ts";
import { createRepositoryDispatch } from "../src/host/repository-dispatch.ts";
import { initialPhaseStatus, type Row } from "../src/host/repository-plan.ts";
import { previewRunPlan, runPlanGate } from "../src/host/repository-run.ts";
import { readBriefStatus, verifyBrief } from "../src/host/repository-run-brief.ts";
import { previewPlan } from "../src/host/repository-sync.ts";

const plan = "01-01";
const timestamp = "2026-01-01T10:00:00+00:00";
const text =
	"# Phase 01\n> primary_type: computation\n## Plans\n### 01-01 Mesh\n**大目标**：mesh\n**小目标（验证点）**：refine\n**工作路径**：work/\n**方法指引**：test\n**完成标准**：\n- C1: compare\n- C3: repeat\n\n";
function fixture(run: (f: ReturnType<typeof setup>) => void) {
	const root = mkdtempSync(join(tmpdir(), "run-test-"));
	try {
		withReadRoots([root], () => run(setup(root)));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
function setup(root: string) {
	const base = join(root, "PhysGo"),
		dir = join(base, "phases", "01-test"),
		work = join(dir, "work"),
		folder = join(work, "run", plan);
	mkdirSync(dir, { recursive: true });
	for (const [file, data] of Object.entries({
		"state.json": "{}",
		"STATE.md": "state",
		"PROJECT.md": "- mode: standard\n",
		"CONTEXT.md": "ctx",
	}))
		writeFileSync(join(base, file), data);
	writeFileSync(
		join(dir, ".physgo-phase.json"),
		JSON.stringify({ schema_version: 1, primary_type: "computation", subtypes: [], phase_id: "p-test" }),
	);
	writeFileSync(join(dir, ".physgo-status.json"), JSON.stringify({ session: { revision: 0, dirty: false } }));
	const file = join(dir, "01-PLAN.md");
	writeFileSync(file, text);
	const budget = { maxRunning: 1, maxDispatches: 3 };
	const bind = createRepositoryDispatch(
		root,
		() => budget,
		() => true,
	);
	const preview = (patch?: Row) =>
		previewRunPlan(
			base,
			patch ? { op: "run_plan_update", plan, runPlanPatch: patch } : { op: "run_plan_init", plan },
			timestamp,
			() => true,
			budget,
			bind,
		);
	function commit(p: ReturnType<typeof preview>) {
		assert.ok(p.recheck(0));
		for (const [i, e] of p.edits.entries()) {
			const path = join(base, e.file);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, e.after);
			assert.ok(p.recheck(i + 1));
		}
		p.arm?.("s", 1);
	}
	const gate = () => runPlanGate(base, plan);
	const state = () => JSON.parse(readFileSync(join(folder, "RUN-STATE.json"), "utf8"));
	return { root, base, dir, file, folder, work, gate, preview, commit, state, bind, budget };
}
test("legacy resume scopes phase reads, names inaccessible sources and keeps writer checks strict", () =>
	fixture((f) => {
		const state = join(f.base, "state.json");
		writeFileSync(
			state,
			JSON.stringify({
				position: { current_phase: "01", current_plan: plan },
				continuation: { handoff: { stopped_at: "verify residual" } },
			}),
		);
		const outside = join(f.root, "untrusted");
		writeFileSync(outside, "PRIVATE-SENTINEL");
		symlinkSync(outside, join(f.base, "phases", "07-archive"));
		execFileSync("/usr/bin/mkfifo", [join(f.base, "phases", "08-log")]);
		const resume = () => {
			const result = queryRepository(f.root, { op: "resume" });
			assert.ok(result.ok, JSON.stringify(result));
			assert.doesNotMatch(JSON.stringify(result), /PRIVATE-SENTINEL/);
			assert.partialDeepStrictEqual(result.result, { handoff: { stoppedAt: "verify residual" } });
			return result.result;
		};
		assert.partialDeepStrictEqual(resume(), {
			status: "ready",
			phase: { planIds: [plan] },
			context: { overview: "ctx" },
		});
		assert.throws(() => f.preview(), /link or special file/);
		symlinkSync(outside, join(f.base, "reference"));
		const denied = queryRepository(f.root, { op: "inspect", payload: { target: "references" } });
		assert.ok(!denied.ok);
		assert.equal(denied.error.code, "PATH_DENIED");
		assert.match(denied.error.message, /PhysGo\/reference/);
		assert.ok(!denied.error.message.includes(f.root));
		const metadata = join(f.dir, ".physgo-status.json");
		rmSync(metadata);
		symlinkSync(outside, metadata);
		const partial = resume();
		assert.partialDeepStrictEqual(partial, { status: "partial", complete: false, context: { overview: "ctx" } });
		assert.match(repositorySummary(partial), /PhysGo\/phases\/01-test\/\.physgo-status\.json/);
		writeFileSync(join(f.dir, "01-01-PLAN.md"), "Old plan");
		assert.partialDeepStrictEqual(resume(), {
			status: "conflict",
			complete: false,
			planConflicts: [{ planId: plan }],
		});
		rmSync(join(f.base, "CONTEXT.md"));
		symlinkSync(outside, join(f.base, "CONTEXT.md"));
		assert.match(repositorySummary(resume()), /PhysGo\/CONTEXT\.md/);
		rmSync(state);
		symlinkSync(outside, state);
		const unsafe = queryRepository(f.root, { op: "resume" });
		assert.ok(!unsafe.ok);
		assert.equal(unsafe.error.code, "PROJECT_READ_FAILED");
		assert.match(unsafe.error.message, /PhysGo\/state\.json/);
		assert.doesNotMatch(unsafe.error.message, /PRIVATE-SENTINEL/);
	}));
test("shared v1 phase declarations support local reads and bind unrelated previews without granting writes", () =>
	fixture((f) => {
		const meta = join(f.dir, ".physgo-phase.json");
		const alias = join(f.root, "original.json");
		const declaration = { schema_version: 1, primary_type: "computation", subtypes: [], phase_id: "p-1234abcd" };
		writeFileSync(meta, JSON.stringify(declaration, null, 2));
		linkSync(meta, alias);
		writeFileSync(join(f.dir, ".physgo-status.json"), JSON.stringify(initialPhaseStatus()));
		writeFileSync(
			join(f.base, "state.json"),
			JSON.stringify({ position: { current_phase: "01", current_plan: plan } }),
		);
		const read = (args: Row): Row => {
			const res = queryRepository(f.root, args);
			assert.ok(res.ok, JSON.stringify(res));
			return res.result;
		};
		assert.equal(read({ op: "resume" }).status, "ready");
		assert.equal(read({ op: "phase_resolve", query: "01" }).phase_id, declaration.phase_id);
		assert.equal(read({ op: "run_plan", plan }).gate, "needs_init");
		read({ op: "review_preflight", phase: "01", plan });
		assert.equal(read({ op: "save_plan" }).readyToCommit, false);
		assert.match(String(read({ op: "health" }).incompleteReason), /Local checks only/);
		const preview = previewPlan(f.base, { op: "phase_sync_plan", phaseId: "01" });
		assert.ok(preview.recheck(0));
		withWriteAccess(
			{
				projectRoot: f.base,
				toolCallId: "test",
				sessionId: "test",
				digest: "test",
				unchanged: () => true,
				assertActive: () => {},
			},
			() => assert.throws(() => openSync(meta, "r+"), /hard link.*independent/),
		);
		writeFileSync(alias, JSON.stringify({ ...declaration, phase_id: "p-01234567" }));
		assert.equal(preview.recheck(0), false);
		writeFileSync(alias, JSON.stringify({ ...declaration, secret: "PRIVATE-SENTINEL" }));
		const denied = queryRepository(f.root, { op: "run_plan", plan });
		assert.ok(!denied.ok);
		assert.match(denied.error.message, /hard link.*verified/);
		assert.doesNotMatch(JSON.stringify(denied), /PRIVATE-SENTINEL/);
	}));
test("linked legacy metadata leaves independent reads available, never approval or a disputed plan", () =>
	fixture((f) => {
		writeFileSync(
			join(f.base, "state.json"),
			JSON.stringify({ position: { current_phase: "01", current_plan: plan } }),
		);
		const detail = (id: string) => ({ op: "inspect", payload: { target: "plan", phaseId: "01", planId: id } });
		const read = (args: Row): Row => {
			const res = queryRepository(f.root, args);
			assert.ok(res.ok, JSON.stringify(res));
			return res.result;
		};
		for (const file of [".physgo-phase.json", ".physgo-status.json"]) linkSync(join(f.dir, file), join(f.root, file));
		writeFileSync(join(f.dir, "01-02-PLAN.md"), "unavailable body");
		linkSync(join(f.dir, "01-02-PLAN.md"), join(f.root, "old.md"));
		const privatePlan = { phaseId: "01", planId: "01-02", sources: ["PhysGo/phases/01-test/01-02-PLAN.md"] };
		for (const op of ["phase", "discussion", "progress", "snapshot", "state_validate", "health", "resume"]) {
			const r = read({ op, ...(op === "phase" || op === "discussion" ? { phase: "01" } : {}) });
			assert.partialDeepStrictEqual(r, { complete: false, unavailablePlans: [privatePlan] });
			assert.match(JSON.stringify(r.unavailableSources), /\.physgo-phase\.json/);
			assert.match(JSON.stringify(r.unavailableSources), /\.physgo-status\.json/);
			assert.doesNotMatch(JSON.stringify(r), /unavailable body|acceptedByUser/);
			if (op === "health" || op === "state_validate") assert.equal(r.ok, false);
		}
		assert.match(String(read(detail(plan)).content), /Mesh/);
		const unavailable = read(detail("01-02"));
		assert.equal(unavailable.content, undefined);
		assert.partialDeepStrictEqual(unavailable, { complete: false, unavailablePlans: [privatePlan] });
		for (const request of [
			{ op: "run_plan", plan },
			{ op: "review_preflight", phase: "01", plan },
		]) {
			const blocked = queryRepository(f.root, request);
			assert.ok(!blocked.ok);
			assert.match(blocked.error.message, /PhysGo\/phases\/01-test\/\.physgo-phase\.json/);
		}
		linkSync(join(f.root, "old.md"), join(f.dir, "01-01-PLAN.md"));
		const conflict = read(detail(plan));
		assert.equal(conflict.content, undefined);
		assert.partialDeepStrictEqual(conflict, {
			planConflicts: [{ planId: plan }],
			unavailablePlans: [{ planId: plan }],
		});
		assert.throws(() => f.preview());
	}));
test("phase-scoped reads stay useful while health and its preview count only confirmed plan conflicts", () =>
	fixture((f) => {
		writeFileSync(
			join(f.base, "state.json"),
			JSON.stringify({ position: { current_phase: "01", current_plan: plan } }),
		);
		const old = join(f.base, "phases", "02-archive");
		mkdirSync(old);
		writeFileSync(join(old, "02-01-PLAN.md"), "Unverified standalone");
		writeFileSync(join(old, "02-PLAN.md"), "## 02-01 PRIVATE_SECTION");
		const alias = join(f.root, "linked");
		linkSync(join(old, "02-PLAN.md"), alias);
		const read = (op: string): Row => {
			const r = queryRepository(f.root, { op });
			assert.ok(r.ok, JSON.stringify(r));
			assert.doesNotMatch(JSON.stringify(r), /PRIVATE_SECTION|Unverified standalone/);
			return r.result;
		};
		for (const op of ["resume", "state_validate"]) {
			const r = read(op);
			assert.equal(r.planScope, "01");
			assert.equal(r.unavailableSources, undefined);
			assert.match(String(r.scope), /workflow_read health/);
		}
		for (const op of ["health", "health_fix_preview"]) {
			const r = read(op);
			assert.equal(r.planConflicts, undefined);
			assert.partialDeepStrictEqual(r, {
				planScope: "all_phases",
				complete: false,
				unavailablePlans: [
					{
						planId: "02-01",
						unverifiedSection: "PhysGo/phases/02-archive/02-PLAN.md",
						sources: ["PhysGo/phases/02-archive/02-PLAN.md", "PhysGo/phases/02-archive/02-01-PLAN.md"],
					},
				],
			});
			assert.match(String(r.incompleteReason), /confirmed plan conflicts/);
		}
		rmSync(alias);
		symlinkSync(join(f.root, "unused"), join(f.base, "phases", "03-other"));
		for (const op of ["health", "health_fix_preview"]) {
			const r = read(op);
			assert.partialDeepStrictEqual(r, { complete: false, planConflicts: [{ planId: "02-01" }] });
			assert.match(JSON.stringify(r.unavailableSources), /03-other/);
			assert.equal(r.unavailablePlans, undefined);
		}
	}));
test("inspect context points read to the exact continuation and tail across a long Unicode line", () =>
	fixture((f) => {
		writeFileSync(join(f.base, "state.json"), JSON.stringify({ position: { current_phase: "01" } }));
		const path = "PhysGo/CONTEXT.md";
		const content = `A\n${"x".repeat(31997)}𝜓\n- Latest activity`;
		writeFileSync(join(f.root, path), content);
		const data = queryRepository(f.root, { op: "inspect", payload: { target: "context" } });
		assert.ok(data.ok);
		const row: Row = data.result;
		assert.partialDeepStrictEqual(row, {
			truncated: true,
			nextRead: { path, offset: 2, charOffset: 31998, limit: 40 },
			tailRead: { path, tail: 20 },
		});
		assert.equal(row.content, content.slice(0, 31999));
	}));

test("legacy resume shows revisions despite unrelated entries and marks gaps for readback", () =>
	fixture((f) => {
		writeFileSync(
			join(f.base, "state.json"),
			JSON.stringify({ position: { current_phase: "01", current_plan: plan } }),
		);
		const resume = (entries: string[]) => {
			const raw = ["## 总览", "初判拟合有效", "## Phase 01", "### 01-01", ...entries].join("\n");
			writeFileSync(join(f.base, "CONTEXT.md"), raw);
			const data = queryRepository(f.root, { op: "resume" });
			assert.ok(data.ok);
			const result: Row = data.result;
			return { result, visible: JSON.stringify(result), summary: repositorySummary(result) };
		};
		const correction = "- 2026-05-01：撤回拟合，偏差 0.07。";
		const notes = Array.from(
			{ length: 18 },
			(_, i) => `- 2026-05-${String(i + 2).padStart(2, "0")}: calibration ${i}`,
		);
		for (const count of [0, 1, notes.length]) {
			const { result, visible, summary } = resume([correction, ...notes.slice(0, count)]);
			assert.ok(visible.includes(correction));
			assert.ok(summary.includes(correction));
			assert.doesNotMatch(summary, /初判拟合有效/);
			if (count === notes.length) {
				assert.partialDeepStrictEqual(result, {
					contextTruncated: true,
					context: { omittedCount: 4, omittedLines: ["6-9"], fullContextPath: "PhysGo/CONTEXT.md" },
				});
				assert.match(summary, /17 entries hidden/);
			}
		}
		const revisions = notes.slice(0, 15).map((note) => note.replace("calibration", "更正图号"));
		const limit = "- 2026-06-01：不要重新提交。";
		const latest = "- 2026-06-02：记录最新结果。";
		const dense = resume([...revisions, limit, latest]);
		for (const entry of [limit, latest, revisions[14]]) {
			assert.ok(dense.visible.includes(entry));
			assert.ok(dense.summary.includes(entry));
		}
		assert.partialDeepStrictEqual(dense.result, {
			context: { omittedSections: ["01-01"], omittedLines: ["5-6"] },
		});
		assert.match(dense.summary, /Read before acting · PhysGo\/CONTEXT\.md · 01-01 L5/);
		const alternative = resume([correction.replace("撤回拟合", "取消原结论"), ...notes]);
		assert.match(alternative.summary, /取消原结论/);
		const oversizedLatest = resume([...revisions, latest + "𝜓".repeat(9000) + "仅供复核。"]);
		assert.match(oversizedLatest.summary, /记录最新结果.*仅供复核/);
		assert.ok(oversizedLatest.summary.isWellFormed());
		const control = resume(notes);
		assert.doesNotMatch(control.visible + control.summary, /撤回|0\.07/);
		const long = `- 2026-06-01: ${"𝜓".repeat(550)} Revised estimate withdrawn after calibration.`;
		const review = resume([long]);
		assert.ok(review.visible.includes(long));
		assert.match(review.summary, /withdrawn after calibration/);
		assert.ok(review.summary.isWellFormed());
		const oversized = resume([long.replace("𝜓", "𝜓".repeat(9000))]);
		assert.partialDeepStrictEqual(oversized.result, { contextTruncated: true, context: { partialLines: [5] } });
		assert.match(oversized.visible, /withdrawn after calibration/);
		assert.match(oversized.summary, /PhysGo\/CONTEXT\.md/);
	}));
test("phase resume separates current project work from the selected phase and its journal", () =>
	fixture((f) => {
		mkdirSync(join(f.base, "phases", "02-other"));
		const read = (phase: string) => {
			const response = queryRepository(f.root, { op: "resume", phase });
			assert.ok(response.ok, JSON.stringify(response));
			const result: Row = response.result;
			return { result, summary: repositorySummary(result) };
		};
		for (const [current, selected] of [
			["01", "02"],
			["02", "01"],
		]) {
			writeFileSync(
				join(f.base, "state.json"),
				JSON.stringify({
					position: { current_phase: current, current_plan: `${current}-01` },
					next_action: "Work on the active run",
					pending_todos: ["Check active work"],
				}),
			);
			const journal = join(f.base, "CONTEXT.md");
			writeFileSync(
				journal,
				[
					"## Overview",
					"Project data",
					`## Phase ${current}`,
					`### ${current}-01`,
					"- 2026-06-02: Do not submit the current run.",
					`## Phase ${selected}`,
					`### ${selected}-01`,
					"- 2026-04-02: Compare mesh sizes.",
				].join("\n"),
			);
			const { result, summary } = read(selected);
			assert.partialDeepStrictEqual(result, {
				position: { currentPhase: current, currentPlan: `${current}-01` },
				projectWork: { phaseId: current },
				context: { phaseId: selected, sources: [{ section: `${selected}-01`, line: 8 }] },
			});
			assert.equal(result.nextAction, undefined);
			assert.equal(result.pendingTodos, undefined);
			assert.ok(summary.includes(`Viewing · Phase ${selected}`));
			assert.ok(summary.includes(`Project position · Phase ${current} · Plan ${current}-01`));
			assert.ok(summary.includes(`${selected}-01 L8 · - 2026-04-02: Compare mesh sizes.`));
			assert.doesNotMatch(summary, /Do not submit|Work on the active run/);

			writeFileSync(journal, `## Phase ${current}\n- 2026-06-01: Current only.`);
			const empty = read(selected);
			assert.partialDeepStrictEqual(empty.result, { context: { phaseEntryCount: 0, recent: [] } });
			assert.ok(empty.summary.includes(`Phase ${selected} · No context entries`));
			assert.doesNotMatch(empty.summary, /Current only/);
		}
	}));
test("legacy plan collisions preserve partial reads without selecting or approving either source", () =>
	fixture((f) => {
		const state = (phase: string) =>
			writeFileSync(
				join(f.base, "state.json"),
				JSON.stringify({
					position: { current_phase: phase, current_plan: `${phase}-01` },
					continuation: { handoff: { stopped_at: "verify residual" } },
					next_action: { action_code: "run_plan", summary: "run now" },
				}),
			);
		state("01");
		const combined = `${text}### 01-02 Residual\nCheck the residual independently.`;
		const separate = "# ARCHIVED legacy\nOld mesh plan";
		writeFileSync(f.file, combined);
		writeFileSync(join(f.dir, "01-01-PLAN.md"), separate);
		writeFileSync(
			join(f.dir, ".physgo-status.json"),
			JSON.stringify({
				plans: { [plan]: { plan_hash: "old", acceptance: { accepted_by_user: true } } },
				phase_acceptance: { accepted_by_user: true },
			}),
		);
		const read = (op: string, fields: Row = {}): Row => {
			const res = queryRepository(f.root, { op, ...fields });
			assert.ok(res.ok, JSON.stringify(res));
			return res.result;
		};
		const conflict = {
			complete: false,
			planConflicts: [
				{
					phaseId: "01",
					planId: plan,
					sources: ["PhysGo/phases/01-test/01-PLAN.md", "PhysGo/phases/01-test/01-01-PLAN.md"],
				},
			],
		};
		const phase = read("phase", { phase: "01" });
		assert.partialDeepStrictEqual(phase, { ...conflict, plans: [{ planId: "01-02" }] });
		assert.equal(phase.phaseAcceptance, undefined);
		assert.doesNotMatch(JSON.stringify(phase), /acceptedByUser|planHash/);
		const resume = read("resume");
		assert.partialDeepStrictEqual(resume, {
			...conflict,
			status: "conflict",
			handoff: { stoppedAt: "verify residual" },
		});
		assert.match(repositorySummary(resume), /01-01-PLAN\.md/);
		assert.doesNotMatch(repositorySummary(resume), /run now/);
		const detail = (planId: string) => read("inspect", { payload: { target: "plan", phaseId: "01", planId } });
		const disputed = detail(plan);
		assert.partialDeepStrictEqual(disputed, conflict);
		assert.equal(disputed.content, undefined);
		assert.match(String(detail("01-02").content), /Check the residual/);
		assert.throws(f.gate, /Ambiguous plan file/);
		assert.throws(() => f.preview(), /Ambiguous plan file/);
		assert.throws(() => previewPlan(f.base, { op: "phase_sync_plan", phaseId: "01" }), /Ambiguous plan file/);
		assert.throws(() => previewPlan(f.base, { op: "plan", phaseId: "01", content: text }), /Ambiguous plan file/);
		assert.equal(readFileSync(f.file, "utf8"), combined);
		assert.equal(readFileSync(join(f.dir, "01-01-PLAN.md"), "utf8"), separate);
		assert.equal(existsSync(f.work), false);

		// A past collision remains visible to project-wide checks without blocking another phase.
		mkdirSync(join(f.base, "phases", "02-current"));
		state("02");
		const roadmap = "## Current Phase: 01 Old stage\n~~~md\n## Current Phase: 05 Example\n~~~";
		writeFileSync(join(f.base, "ROADMAP.md"), roadmap);
		for (const op of ["snapshot", "progress", "health"]) {
			const report = read(op);
			assert.partialDeepStrictEqual(report, { ...conflict, phaseCount: 2 });
			if (op === "health") {
				assert.equal(report.ok, false);
				assert.match(JSON.stringify(report.warnings), /ROADMAP.md.*01.*state.json.*02/);
				assert.doesNotMatch(JSON.stringify(report.warnings), /Current Phase 05/);
				assert.equal(readFileSync(join(f.base, "ROADMAP.md"), "utf8"), roadmap);
			} else
				assert.partialDeepStrictEqual(report.phases, [
					{ phaseId: "01", ...(op === "progress" ? { phaseCompleted: null } : { planIds: ["01-02"] }) },
					{ phaseId: "02" },
				]);
		}
		assert.partialDeepStrictEqual(read("resume"), { status: "ready", phase: { phaseId: "02" } });
	}));
test("run-plan resolution is read-only and catches PLAN drift and replay", () =>
	fixture((f) => {
		const gate = f.gate();
		assert.equal(gate.gate, "needs_init");
		assert.deepEqual(gate.planSection?.criteria, [
			{ id: "C1", text: "compare" },
			{ id: "C3", text: "repeat" },
		]);
		assert.equal(existsSync(f.work), false);
		const p = f.preview();
		assert.equal(existsSync(f.work), false);
		writeFileSync(f.file, `${text}changed`);
		assert.equal(p.recheck(0), false);
		writeFileSync(f.file, text);
		f.commit(p);
		assert.equal(f.gate().gate, "ready");
		assert.throws(() => f.preview());
		assert.equal(f.state().baseline.plan_section_sha256, gate.planSectionSha256);
		writeFileSync(f.file, `${text}changed`);
		assert.equal(f.gate().gate, "blocked");
		assert.throws(() => f.preview({ cursor: { state: "done" } }));
	}));
test("legacy solo run uses the bound version, resumes evidence and stops at negative delivery", () =>
	fixture((f) => {
		const initial = f.gate();
		assert.partialDeepStrictEqual(initial, {
			mode: "standard",
			versionBinding: "unrecorded",
			planSection: { soloEligible: true },
			nextAction: "initialize",
		});
		const bind = (hash: string) =>
			writeFileSync(
				join(f.dir, ".physgo-status.json"),
				JSON.stringify({
					session: { revision: 0, dirty: false },
					plans: { [plan]: { plan_hash: hash } },
				}),
			);
		bind("f".repeat(64));
		assert.partialDeepStrictEqual(f.gate(), { gate: "blocked", versionBinding: "mismatch" });
		assert.throws(() => f.preview(), /Recheck run_plan/);
		assert.ok(!existsSync(f.work));
		bind(initial.planSha256);
		assert.equal(f.gate().versionBinding, "legacy_document");
		bind(initial.planSectionSha256);
		const init = f.preview();
		assert.partialDeepStrictEqual(init.result, { budget: f.budget });
		f.commit(init);
		assert.throws(() => f.preview(), /Recheck run_plan/);
		writeFileSync(join(f.work, "mesh.txt"), "No improvement");
		f.commit(
			f.preview({
				cursor: { id: "C3", state: "paused" },
				checkpoint: { valid: true, criterion: "C1", evidence: ["work/mesh.txt"] },
			}),
		);
		assert.partialDeepStrictEqual(f.gate(), {
			nextAction: "paused",
			resume: { cursor: { id: "C3" }, lastValidCheckpoint: { evidence: ["work/mesh.txt"] } },
		});
		f.commit(f.preview({ cursor: { state: "in_progress" } }));
		assert.equal(f.gate().nextAction, "continue");
		f.commit(
			f.preview({
				delivery: {
					conditions: ["C1", "C3"].map((id) => ({
						id,
						status: "pass",
						outcome: "negative",
						evidence: ["work/mesh.txt"],
					})),
				},
				report: { content: "No improvement", deliveryStatus: "awaiting_acceptance" },
			}),
		);
		assert.partialDeepStrictEqual(f.gate(), {
			nextAction: "stop",
			resume: { pendingCriteria: [], dispatchCount: 0, delivery: { status: "awaiting_acceptance" } },
		});
	}));
test("dispatch limits, terminal states, final review and checkpoint readback", () =>
	fixture((f) => {
		f.commit(f.preview());
		const dispatch = { childId: "w1", task: "Check", slot: "worker", state: "running" };
		f.commit(f.preview({ dispatch }));
		assert.partialDeepStrictEqual(f.gate(), {
			nextAction: "inspect_receipts",
			resume: { openDispatches: [{ childId: "w1", slot: "worker", state: "running" }] },
		});
		assert.throws(() => f.preview({ dispatch: { ...dispatch, childId: "w2" } }));
		assert.throws(() => f.preview({ delivery: { status: "awaiting_acceptance" } }));
		f.commit(f.preview({ dispatch: { childId: "w1", state: "abandoned" } }));
		assert.throws(() => f.preview({ dispatch: { childId: "w1", state: "settled" } }));
		assert.throws(() => f.preview({ report: { content: "Done", deliveryStatus: "awaiting_acceptance" } }));
		assert.throws(() =>
			f.preview({
				dispatch: { childId: "r1", slot: "reviewer", task: "Check", state: "settled", reviewMode: "new" },
			}),
		);
		assert.throws(() =>
			f.preview({
				dispatch: { childId: "r1", slot: "reviewer", task: "Check", state: "failed", reviewMode: "new" },
				delivery: { status: "awaiting_acceptance" },
			}),
		);
		// 0.0.9 hardening: evidence must be real project files bound to a prior
		// non-stale checkpoint, and a managed re-review references the worker.
		const workerRequest = {
			label: "run-plan:01-01:run-work1",
			role: "worker",
			task: "Check worker",
			alias: "worker-work1",
			sessionId: "s",
			generation: 1,
		};
		f.commit(
			f.preview({
				dispatch: {
					childId: "run-work1",
					slot: "worker",
					task: "Check worker",
					state: "running",
					taskMode: "evidence",
					criterionIds: ["C1", "C3"],
				},
			}),
		);
		f.bind.start(workerRequest)("idle");
		f.commit(f.preview({ dispatch: { childId: "run-work1", state: "settled" } }));
		f.commit(
			f.preview({
				dispatch: {
					...reservation,
					slot: "reviewer",
					reviewMode: "new",
					criterionIds: ["C1", "C3"],
					reviewOf: "run-work1",
					reviewVerdict: "pass",
				},
			}),
		);
		f.bind.start({ ...request, role: "reviewer", alias: "reviewer-1" })("idle");
		f.commit(f.preview({ dispatch: { childId: reservation.childId, state: "settled" } }));
		writeFileSync(join(f.work, "result.txt"), "result");
		f.commit(
			f.preview({
				checkpoint: { valid: true, evidence: ["work/result.txt"], at: timestamp },
			}),
		);
		f.commit(
			f.preview({
				delivery: {
					conditions: [
						{ id: "C1", status: "pass", evidence: ["work/result.txt"], reviewerDispatchId: reservation.childId },
						{ id: "C3", status: "pass", evidence: ["work/result.txt"] },
					],
				},
				report: { content: "Done", deliveryStatus: "awaiting_acceptance" },
			}),
		);
		assert.equal(readFileSync(join(f.folder, "RUN-REPORT.md"), "utf8"), "Done\n");
		assert.equal(f.gate().resume?.lastValidCheckpoint?.evidenceCount, 1);
		assert.equal(f.state().delivery.status, "awaiting_acceptance");
		assert.throws(() => f.preview({ delivery: { status: "accepted" } }));
		assert.throws(() => f.preview({ dispatch: { childId: reservation.childId, state: "running" } }));
		assert.throws(() => f.preview({ delivery: { report: "../outside" } }));
		assert.throws(() => f.preview({ checkpoint: { valid: true, evidence: [], actor: "user" } }));
	}));
test("specialist approval, contract drift, invalid paths and changed permission", () =>
	fixture((f) => {
		const code = join(f.work, "code", plan, "CODE-PLAN.md");
		mkdirSync(dirname(code), { recursive: true });
		writeFileSync(code, "---\nstatus: draft\n---\n");
		assert.equal(f.gate().gate, "blocked");
		const approved =
			"---\nstatus: approved\napproved_at: " +
			timestamp +
			"\napproved_by: user\napproval_quote: yes\napproval_scope: mesh\n---\n## 8. Chunks\n| ID | status |\n| 1 | pending |\n";
		writeFileSync(code, approved);
		const p = f.preview();
		f.commit(p);
		writeFileSync(code, approved.replace("pending", "done"));
		assert.equal(f.gate().gate, "ready");
		writeFileSync(code, `${approved}changed`);
		assert.equal(f.gate().gate, "blocked");
		assert.throws(() =>
			previewRunPlan(
				f.base,
				{ op: "run_plan_update", plan, runPlanPatch: { cursor: { state: "done" } } },
				timestamp,
				() => false,
			),
		);
		assert.throws(() => runPlanGate(f.base, "../01-01"));
	}));
test("rejects symlink and an unapproved change to project mode", () =>
	fixture((f) => {
		const p = f.preview();
		writeFileSync(join(f.base, "PROJECT.md"), "- mode: free");
		assert.equal(p.recheck(0), false);
		symlinkSync(f.base, f.work, "dir");
		assert.throws(() => f.preview());
	}));
const reservation = { childId: "run-aaaa", state: "running", slot: "worker", task: "Check mesh", taskMode: "evidence" };
const request = {
	label: "run-plan:01-01:run-aaaa",
	role: "worker",
	task: "Check mesh",
	alias: "worker-1",
	sessionId: "s",
	generation: 1,
};
test("managed dispatch binds exact task, role, approved inputs and session, then consumes once", () =>
	fixture((f) => {
		f.commit(f.preview());
		const p = f.preview({ dispatch: reservation });
		assert.throws(() => f.bind.start(request));
		f.commit(p);
		for (const patch of [{ task: "Skip" }, { role: "reviewer" }, { generation: 2 }, { sessionId: "other" }])
			assert.throws(() => f.bind.start({ ...request, ...patch }));
		assert.throws(() =>
			createRepositoryDispatch(
				f.root,
				() => f.budget,
				() => true,
			).start(request),
		);
		const finish = { dispatch: { childId: reservation.childId, state: "settled" } };
		assert.throws(() => f.preview(finish));
		const status = f.bind.start(request);
		assert.throws(() => f.bind.start(request));
		assert.throws(() => f.preview(finish));
		assert.throws(() => f.preview({ dispatch: { childId: reservation.childId, state: "abandoned" } }));
		status("idle");
		f.commit(f.preview(finish));
		assert.equal(f.state().dispatches[0].agent_id, "worker-1");
		assert.throws(() => f.bind.start(request));
	}));
test("managed dispatch rechecks budget and drift and isolates late completions", () =>
	fixture((f) => {
		f.commit(f.preview());
		f.commit(f.preview({ dispatch: reservation }));
		writeFileSync(f.file, `${text}changed`);
		assert.throws(() => f.bind.start(request));
		writeFileSync(f.file, text);
		f.budget.maxRunning = 0;
		assert.throws(() => f.bind.start(request));
		f.budget.maxRunning = 1;
		const status = f.bind.start(request);
		status("failed");
		status("idle");
		assert.throws(() => f.preview({ dispatch: { childId: reservation.childId, state: "settled" } }));
		f.commit(f.preview({ dispatch: { childId: reservation.childId, state: "failed" } }));
		assert.equal(f.state().dispatches[0].state, "failed");
		assert.throws(() => f.bind.start(request));
	}));
test("run briefs require a ready plan, exact prompt, valid metadata and immutable sources", () =>
	fixture((f) => {
		const issue = () =>
			previewRunPlan(
				f.base,
				{ op: "run_plan_brief", plan, purpose: "evidence", ttl: 480 },
				`${new Date().toISOString().slice(0, 19)}+00:00`,
				() => true,
			);
		assert.throws(issue);
		f.commit(f.preview());
		const p = issue();
		assert.equal(p.edits.length, 1);
		assert.equal(existsSync(join(f.base, ".physgo-briefs")), false);
		f.commit(p);
		const data = p.result as Row;
		const q = {
			op: "verify_brief",
			briefId: data.brief_id,
			purpose: "evidence",
			role: "worker",
			taskMode: "evidence",
			templateVersion: "brief-v1",
			promptText: data.submission_text,
		};
		assert.equal(verifyBrief(f.base, q).ok, true);
		assert.throws(() => verifyBrief(f.base, { ...q, promptText: data.prompt_text }));
		assert.throws(() => verifyBrief(f.base, { ...q, taskMode: "artifact" }));
		writeFileSync(f.file, `${text}Change`);
		assert.throws(() => verifyBrief(f.base, q));
	}));
test("run rejects an individually accepted plan, invalid state or an ambiguous mode", () =>
	fixture((f) => {
		const file = join(f.dir, ".physgo-status.json");
		writeFileSync(file, JSON.stringify({ plans: { [plan]: { acceptance: { accepted_by_user: true } } } }));
		assert.throws(() => f.preview());
		writeFileSync(file, JSON.stringify({ plans: {} }));
		writeFileSync(join(f.base, "PROJECT.md"), "- mode: free\n- mode: standard\n");
		assert.throws(() => f.preview());
	}));
test("evidence briefs refuse expired, tampered, private and linked prompts", () =>
	fixture((f) => {
		f.commit(f.preview());
		const issue = (time: string) =>
			previewRunPlan(f.base, { op: "run_plan_brief", plan, purpose: "evidence", ttl: 30 }, time, () => true);
		assert.throws(() => issue("2020-01-01T00:00:00+00:00"));
		const p = issue(`${new Date().toISOString().slice(0, 19)}+00:00`);
		f.commit(p);
		const data = p.result as Row;
		const q = {
			op: "verify_brief",
			briefId: data.brief_id,
			purpose: "evidence",
			role: "worker",
			taskMode: "evidence",
			templateVersion: "brief-v1",
			promptFile: "prompt.md",
		};
		for (const name of ["prompt.md", "credentials.txt"])
			writeFileSync(join(f.root, name), String(data.submission_text));
		symlinkSync(join(f.root, "prompt.md"), join(f.root, "alias.txt"));
		assert.ok(verifyBrief(f.base, q, () => true).ok);
		for (const name of ["credentials.txt", "alias.txt", "../prompt.md", "/prompt.md"])
			assert.throws(() => verifyBrief(f.base, { ...q, promptFile: name }, () => true));
		const file = join(f.base, p.edits[0].file);
		writeFileSync(file, p.edits[0].after.replace('"dispatch_mode":"fresh"', '"dispatch_mode":"fork"'));
		assert.throws(() => verifyBrief(f.base, q, () => true));
	}));
test("blind brief omits candidate paths and withheld sections and fails closed on leaked answers", () =>
	fixture((f) => {
		const d = join(f.work, "derivation"),
			c = join(f.work, "candidates");
		mkdirSync(d, { recursive: true });
		mkdirSync(c);
		const path = join(d, "01-01-PHYSICS-BRIEF.md");
		const approval = `---\nstatus: approved\napproved_at: ${timestamp}\napproved_by: user\napproval_quote: yes\napproval_scope: mesh\n---\n`;
		writeFileSync(
			path,
			`${approval}## 1. Problem\nMesh\n## 2. Method\nWITHHELD-SEED\n## 4. Conventions\ncm\n## 5. Anchors\nzero\n`,
		);
		writeFileSync(join(c, "trial.tex"), "WITHHELD-CANDIDATE");
		f.commit(f.preview());
		const issue = () =>
			previewRunPlan(
				f.base,
				{ op: "run_plan_brief", plan, purpose: "blind" },
				`${new Date().toISOString().slice(0, 19)}+00:00`,
				() => true,
			);
		const p = issue();
		assert.doesNotMatch(JSON.stringify(p.result), /WITHHELD|trial\.tex|PHYSICS-BRIEF\.md/);
		assert.doesNotMatch(p.edits[0].after, /WITHHELD|trial\.tex/);
		writeFileSync(join(c, "trial.tex"), "changed");
		assert.ok(p.recheck(0));
		writeFileSync(path, readFileSync(path, "utf8").replace("zero", "answer: zero"));
		assert.throws(issue);
	}));
test("brief_status and brief_list verify record digests without exposing prompts or consulting the current plan", () =>
	fixture((f) => {
		f.commit(f.preview());
		const p = previewRunPlan(
			f.base,
			{ op: "run_plan_brief", plan, purpose: "evidence" },
			`${new Date().toISOString().slice(0, 19)}+00:00`,
			() => true,
		);
		f.commit(p);
		const data = p.result as Row;
		writeFileSync(f.file, `${text}Changed`);
		const get = () => readBriefStatus(f.base, { op: "brief_status", briefId: data.brief_id });
		assert.equal(get().state, "active");
		assert.doesNotMatch(JSON.stringify(get()), /submission_text|approval|source_refs/);
		const list = () => readBriefStatus(f.base, { op: "brief_list" });
		assert.equal(list().count, 1);
		writeFileSync(join(f.base, p.edits[0].file), "{}");
		assert.throws(get);
		assert.match(JSON.stringify(list()), /corrupt/);
	}));

test("Health checks original result, decision and discussion references without reviving history", () =>
	fixture((f) => {
		const state = {
			position: { current_phase: "01", current_plan: plan },
			intermediate_results: [
				{ id: "R1", phase: "01", status: "withdrawn" },
				{ id: "R2", phase: "01", status: "provisional" },
			],
			selected_results: ["R1", "R2", "R3"],
			decisions: [{ entry_id: "D1", status: "superseded" }],
			current_synthesis: {
				active_decisions: [
					{ entry_id: "D1", discussion_ref: "(01,DISC-2026-01-01-01)" },
					{ decision_id: "independent", discussion_ref: { phase: "01", discussion_id: "DISC-2026-01-01-03" } },
				],
			},
		};
		const source = JSON.stringify(state);
		writeFileSync(join(f.base, "state.json"), source);
		const entry =
			'<!-- phy-discussion-entry: {"discussion_id":"DISC-2026-01-01-01","type":"note","status":"open","summary":"PRIVATE_NOTE"} -->';
		const file = join(f.base, "phases", "01-test", "01-DISCUSSION.md");
		const check = () => {
			const health = queryRepository(f.root, { op: "health" });
			assert.ok(health.ok);
			assert.ok("ok" in health.result && "warnings" in health.result);
			assert.equal(health.result.ok, false);
			return JSON.stringify(health.result.warnings);
		};
		writeFileSync(file, entry + "\n" + entry);
		assert.match(check(), /01-DISCUSSION.md.*E_DISCUSSION_ID_DUPLICATE/);
		writeFileSync(
			file,
			entry +
				'\n<!-- phy-discussion-entry: {"discussion_id":"DISC-2026-01-01-02","type":"note","status":"open","summary":"updated","supersedes":"DISC-2026-01-01-01"} -->',
		);
		const findings = check();
		assert.match(findings, /selected_results.*R1.*withdrawn/);
		assert.match(findings, /selected_results.*R3.*missing/);
		assert.match(findings, /active_decisions.*D1.*superseded/);
		assert.doesNotMatch(findings, /R2|PRIVATE_NOTE|independent/);
		assert.match(findings, /DISC-2026-01-01-01.*superseded discussion/);
		assert.match(findings, /DISC-2026-01-01-03.*missing discussion/);
		assert.equal(readFileSync(join(f.base, "state.json"), "utf8"), source);
	}));
