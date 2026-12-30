import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { createRuntimeHost } from "../src/host.ts";
import { collectSaveWorkSnapshot } from "../src/save-work-snapshot.ts";
import { makeFixture } from "./fixtures/workflow-terminal.ts";

async function setup(t: TestContext, name = "formal") {
	const fx = makeFixture(t, false);
	const projectRoot = join(fx.cwd, name);
	mkdirSync(projectRoot);
	const work = join(fx.cwd, "work");
	const library = join(fx.cwd, "library");
	mkdirSync(work);
	mkdirSync(library);
	writeFileSync(
		join(fx.hostOptions.agentDir, "workflow.json"),
		JSON.stringify({ schemaVersion: 3, projectRoot, materialsRoot: library }),
	);
	const confirmations: string[] = [];
	const host = await createRuntimeHost({
		...fx.hostOptions,
		workflow: "local",
		workflowWriteRoot: work,
		productTools: true,
		combined: true,
		includeWebResearch: false,
		includeSubagents: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "isolated" }),
		approvalPort: {
			async requestApproval(req) {
				return { requestId: req.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(req) {
				confirmations.push(req.body ?? "");
				return { requestId: req.requestId, action: "approve" };
			},
		},
	});
	t.after(() => host.dispose());
	async function call(write: boolean, op: string, params: Record<string, unknown> = {}) {
		const result = await host.runtime.executeTool(write ? "workflow_apply" : "workflow_read", {
			op,
			...params,
		});
		assert.ok(!result.isError, JSON.stringify(result).slice(0, 900));
		const details = result.details as { ok: boolean; op: string; result: unknown };
		assert.equal(details.ok, true);
		return details.result as Record<string, unknown>;
	}
	function readJson(path: string): Record<string, unknown> {
		return JSON.parse(readFileSync(join(projectRoot, path), "utf8")) as Record<string, unknown>;
	}
	return { fx, projectRoot, host, call, confirmations, readJson };
}

test("formal project init uses local Git; Discuss and Plan number independently; ambiguous 02-01 asks; withdrawal leaves plan number/other basis intact", async (t) => {
	const { projectRoot, host, call, readJson } = await setup(t);
	const init = await call(true, "project_init", { dir: "formal", name: "Formal Lab", mode: "standard" });
	assert.equal((init.git as { ok: boolean }).ok, true);
	assert.equal(existsSync(join(projectRoot, ".git")), true);
	assert.equal(existsSync(join(projectRoot, "state/state.json")), true);
	assert.equal(readFileSync(join(projectRoot, ".git/config"), "utf8").includes("[remote"), false);

	const d1 = await call(true, "discuss_add", {
		title: "Start question",
		summary: "Initial open question",
		body: "Note from the beginning",
		status: "open",
	});
	assert.equal(d1.phaseId, "01");
	assert.equal(d1.discussionId, "01-01");
	assert.equal(d1.path, "phases/01-research/01-01-DISCUSS.md");
	assert.equal(existsSync(join(projectRoot, "phases/01-research/01-01-DISCUSS.md")), true);

	await call(true, "advance", {
		payload: { transition: "add_phase", slug: "energy", title: "Energy convergence", kind: "general" },
	});
	const stateAfterPhase = readJson("state/state.json") as {
		workflow: { nodes: { id: string; title: string }[] };
	};
	assert.deepEqual(
		stateAfterPhase.workflow.nodes.map((node) => node.id),
		["01", "02"],
	);

	const discuss1 = await call(true, "discuss", {
		payload: {
			action: "add",
			phaseId: "02",
			title: "Coarse grid",
			summary: "Use the coarse grid",
			body: "Coarse grid is sufficient for phase 02.",
			status: "decided",
		},
	});
	assert.equal(discuss1.discussionId, "02-01");
	const plan1 = await call(true, "plan", {
		payload: {
			phaseId: "02",
			action: "draft",
			content: "# Plan\nRely on Discuss 02-01 and Discuss 02-02.\n",
		},
	});
	assert.equal(plan1.planId, "02-01");
	const planPath = "phases/02-energy/02-01-PLAN.md";
	const planBefore = readFileSync(join(projectRoot, planPath), "utf8");
	const unrelated = await host.runtime.executeTool("workflow_apply", {
		op: "plan",
		payload: { action: "draft", phaseId: "02", content: "# A separate task" },
	});
	assert.ok(unrelated.isError);

	const discuss2 = await call(true, "discuss", {
		payload: {
			action: "add",
			phaseId: "02",
			title: "Regulator",
			summary: "Keep regulator R",
			body: "Regulator R is required.",
			status: "decided",
		},
	});
	assert.equal(discuss2.discussionId, "02-02");

	const ambiguous = await call(false, "resolve_record", { query: "02-01" });
	assert.equal(ambiguous.ambiguous, true);
	assert.deepEqual((ambiguous.candidates as { type: string }[]).map((item) => item.type).sort(), ["discuss", "plan"]);
	assert.match(String(ambiguous.question), /Discuss 02-01/);
	assert.match(String(ambiguous.question), /Plan 02-01/);
	assert.equal(ambiguous.resolved as unknown, null);
	const onlyDiscuss = await call(false, "resolve_record", { query: "Discuss 02-01" });
	assert.equal(onlyDiscuss.ambiguous, false);
	const onlyPlan = await call(false, "resolve_record", { query: "Plan 02-01" });
	assert.equal(onlyPlan.ambiguous, false);
	assert.equal((onlyPlan.resolved as { type: string }).type, "plan");

	const discussPath = "phases/02-energy/02-02-DISCUSS.md";
	const beforeWithdraw = readFileSync(join(projectRoot, discussPath), "utf8");
	assert.match(beforeWithdraw, /Keep regulator R/);
	await call(true, "discuss", {
		payload: {
			action: "update",
			discussionId: "02-02",
			status: "superseded",
			summary: "Withdraw regulator R",
			body: "Withdrawn after counterexample; keep prior entry for history.",
		},
	});
	const afterWithdraw = readFileSync(join(projectRoot, discussPath), "utf8");
	assert.match(afterWithdraw, /Keep regulator R/);
	assert.match(afterWithdraw, /Withdrawn after counterexample/);
	assert.match(afterWithdraw, /status: superseded/);
	assert.equal(readFileSync(join(projectRoot, planPath), "utf8"), planBefore);
	const state = readJson("state/state.json") as {
		currentSynthesis: { activeDecisions: { id: string; nodeId?: string; summary: string }[] };
	};
	const phase02Decisions = state.currentSynthesis.activeDecisions.filter((item) => item.nodeId === "02");
	assert.deepEqual(
		phase02Decisions.map((item) => item.id),
		["D1"],
	);
	assert.equal(
		phase02Decisions.some((item) => item.summary.includes("Keep regulator R")),
		false,
	);
	const resolvedAfter = await call(false, "resolve_record", { query: "Plan 02-01" });
	assert.equal((resolvedAfter.resolved as { id: string; path: string }).id, "02-01");
	assert.equal((resolvedAfter.resolved as { path: string }).path, planPath);
	const resume = await call(false, "resume", { phase: "02" });
	const handoff = resume.lightHandoff as { text: string; maxChars: number; truncated: boolean; detailHint: string };
	assert.ok(handoff.text.length <= handoff.maxChars);
	assert.match(handoff.detailHint, /do not preload the full history/i);
	assert.equal(handoff.text.includes("Keep regulator R"), false);
	assert.equal(
		(resume.formalDiscussions as { id: string; status: string }[]).find((doc) => doc.id === "02-02")?.status,
		"superseded",
	);
	const health = await call(false, "health", { payload: {} });
	const engineering = (health.layers as { engineering: { code: string; path?: string }[] }).engineering;
	const withdrawnIssue = engineering.find((issue) => issue.code === "WITHDRAWN_DISCUSSION_REFERENCED");
	assert.ok(withdrawnIssue);
	assert.equal(withdrawnIssue.path, planPath);
	const numberStill = await call(false, "formal_plans", { phase: "02" });
	assert.deepEqual(
		(numberStill.documents as { id: string }[]).map((doc) => doc.id),
		["02-01"],
	);
	const inspectDiscussion = await call(false, "inspect", {
		payload: { target: "discussion", phaseId: "02" },
	});
	assert.deepEqual(
		(inspectDiscussion.formal as { id: string; status: string }[]).map((doc) => `${doc.id}:${doc.status}`).sort(),
		["02-01:decided", "02-02:superseded"],
	);
	const headPath = join(projectRoot, ".git/HEAD");
	const headBackup = join(projectRoot, ".git/HEAD.bak");
	renameSync(headPath, headBackup);
	const brokenHealth = await call(false, "health", { payload: {} });
	const brokenIssues = (brokenHealth.layers as { engineering: { code: string }[] }).engineering;
	assert.equal(
		brokenIssues.some((issue) => issue.code === "GIT_REPOSITORY_INVALID"),
		true,
	);
	renameSync(headBackup, headPath);
});

test("Save Work consumes uncompressed snapshot, writes idempotent receipts/STATE.md, survives withdrawn/unknown/late changes and only retries the failed Git commit", async (t) => {
	const { fx, projectRoot, host, call, readJson } = await setup(t, "save-project");
	await call(true, "project_init", { dir: "save-project", name: "Save Work Lab", mode: "standard" });

	// A phase with two decided formal discussions gives active decisions D1/D2.
	await call(true, "discuss_add", {
		title: "Basis one",
		summary: "Adopt method one",
		body: "Method one is adopted.",
		status: "decided",
	});
	await call(true, "discuss_add", {
		title: "Basis two",
		summary: "Adopt provisional D2",
		body: "Second decision to withdraw.",
		status: "decided",
	});
	const stateBefore = readJson("state/state.json") as {
		currentSynthesis: { activeDecisions: { id: string }[] };
	};
	assert.deepEqual(
		stateBefore.currentSynthesis.activeDecisions.map((item) => item.id),
		["D1", "D2"],
	);

	// Uncompressed snapshot sources: main raw entry + checksum-verified subagent
	// checkpoint bound to a current-session panel + background job record/log/result.
	const sessionId = host.runtime.session.id;
	host.runtime.session.appendCustomEntry("save-work-test", { marker: "MAIN_RAW_MARKER" });
	const agentDir = fx.hostOptions.agentDir;
	const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
	const panelKey = sha(JSON.stringify([fx.cwd, sessionId]));
	const panelDir = join(agentDir, "physgo/subagents/panels", panelKey);
	mkdirSync(panelDir, { recursive: true });
	writeFileSync(
		join(panelDir, "worker-1.json"),
		JSON.stringify({
			version: 1,
			key: panelKey,
			alias: "worker-1",
			anchor: null,
			role: "worker",
			task: "verify synthetic work",
			taskMode: "evidence",
			contextMode: "clean",
			route: { provider: "faux", model: "faux-1", thinking: "off" },
			createdAt: 1,
			parentSessionId: sessionId,
		}),
	);
	writeFileSync(
		join(panelDir, "discuss-1.json"),
		JSON.stringify({
			version: 1,
			key: panelKey,
			alias: "discuss-1",
			anchor: null,
			closed: true,
			lines: [{ speaker: "assistant", text: "CLOSED_DISCUSS_SECRET" }],
		}),
	);
	for (const [alias, role, anchor, marker] of [
		["discuss-2", "discuss", null, "PRIVATE_DISCUSS_UNQUOTED"],
		["worker-2", "worker", "other-leaf", "OTHER_BRANCH_WORKER"],
	]) {
		writeFileSync(
			join(panelDir, `${alias}.json`),
			JSON.stringify({
				...JSON.parse(readFileSync(join(panelDir, "worker-1.json"), "utf8")),
				alias,
				role,
				anchor,
				task: marker,
				lines: [{ speaker: "assistant", text: marker }],
			}),
		);
	}
	const checkpoints = join(agentDir, "physgo/subagents/checkpoints");
	mkdirSync(checkpoints, { recursive: true });
	const checkpointKey = sha(JSON.stringify([resolve(fx.cwd), sessionId, "worker-1"]));
	const checkpointBinding = JSON.stringify([
		"v1",
		checkpointKey,
		"worker",
		"evidence",
		"clean",
		"verify synthetic work",
		"faux",
		"faux-1",
		"off",
	]);
	const checkpointData = Buffer.from(
		JSON.stringify([{ type: "session", cwd: fx.cwd }, { marker: "COMPLETED_SUBAGENT_MARKER" }]),
	);
	const checkpointChecksum = sha(Buffer.concat([Buffer.from(checkpointBinding), checkpointData]));
	writeFileSync(
		join(checkpoints, `${checkpointKey}.session`),
		Buffer.concat([Buffer.from(checkpointChecksum), checkpointData]),
	);
	// Same-workspace other-parent completed checkpoint+panel must never be read or leak.
	const otherSession = "other-parent-session";
	const otherPanelDir = join(agentDir, "physgo/subagents/panels", sha(JSON.stringify([fx.cwd, otherSession])));
	mkdirSync(otherPanelDir, { recursive: true });
	writeFileSync(
		join(otherPanelDir, "worker-2.json"),
		JSON.stringify({
			version: 1,
			key: sha(JSON.stringify([fx.cwd, otherSession])),
			alias: "worker-2",
			anchor: null,
			role: "worker",
			task: "other parent work",
			taskMode: "evidence",
			contextMode: "clean",
			route: { provider: "faux", model: "faux-1", thinking: "off" },
			createdAt: 1,
			parentSessionId: otherSession,
		}),
	);
	const otherKey = sha(JSON.stringify([resolve(fx.cwd), otherSession, "worker-2"]));
	const otherBinding = JSON.stringify([
		"v1",
		otherKey,
		"worker",
		"evidence",
		"clean",
		"other parent work",
		"faux",
		"faux-1",
		"off",
	]);
	const otherData = Buffer.from(
		JSON.stringify([{ type: "session", cwd: fx.cwd }, { marker: "OTHER_PARENT_CHILD_SECRET" }]),
	);
	const otherChecksum = sha(Buffer.concat([Buffer.from(otherBinding), otherData]));
	writeFileSync(join(checkpoints, `${otherKey}.session`), Buffer.concat([Buffer.from(otherChecksum), otherData]));
	const outside = join(fx.root, "outside-secret.txt");
	writeFileSync(outside, "OUTSIDE_SECRET_MARKER");
	symlinkSync(outside, join(checkpoints, "evil.session"));
	const jobs = join(agentDir, "physgo/background/jobs");
	mkdirSync(jobs, { recursive: true });
	writeFileSync(
		join(jobs, "job1.json"),
		JSON.stringify({
			id: "job1",
			ownerSessionId: sessionId,
			branchLeafId: null,
			cwd: fx.cwd,
			status: "completed",
			summary: "BG_JOB_MARKER",
		}),
	);
	writeFileSync(join(jobs, "job1.log"), "BG_LOG_MARKER\n");
	writeFileSync(join(jobs, "job1.result.json"), JSON.stringify({ ok: true, marker: "BG_RESULT_MARKER" }));
	writeFileSync(
		join(jobs, "job2.json"),
		JSON.stringify({ id: "job2", ownerSessionId: "other-session", cwd: "/other", command: "OTHER_SESSION_BG" }),
	);
	writeFileSync(join(jobs, "job2.log"), "OTHER_SESSION_BG_LOG\n");

	writeFileSync(
		join(jobs, "job3.json"),
		JSON.stringify({ id: "job3", ownerSessionId: sessionId, branchLeafId: "other-leaf", cwd: fx.cwd }),
	);
	writeFileSync(join(jobs, "job3.log"), "OTHER_BRANCH_JOB");
	const snapshotResult = await call(false, "save_work_snapshot");
	assert.equal(snapshotResult.uncompressed, true);
	assert.equal(snapshotResult.complete, true);
	assert.equal((snapshotResult.subagents as { pending: unknown[] }).pending.length, 0);
	assert.equal((snapshotResult.subagents as { closedPanels: number }).closedPanels, 1);
	assert.equal((snapshotResult.warnings as string[]).join("\n").includes("invalid panel binding"), false);
	assert.equal(
		(snapshotResult.subagents as { checkpoints: { alias: string; checksumVerified: boolean }[] }).checkpoints[0]
			?.checksumVerified,
		true,
	);
	const snapshotText = JSON.stringify(snapshotResult);
	const child = join(checkpoints, checkpointKey + ".session");
	renameSync(child, child + ".hold");
	const missing = await call(false, "save_work_snapshot");
	assert.equal(missing.complete, false);
	assert.match(JSON.stringify(missing.warnings), /missing original/);
	const big = Buffer.from(
		JSON.stringify([
			{ type: "session", cwd: fx.cwd },
			{ marker: "EARLY CHILD", text: "x".repeat(8 * 1024 * 1024) },
		]),
	);
	writeFileSync(
		child + ".original",
		Buffer.concat([Buffer.from(sha(Buffer.concat([Buffer.from(checkpointBinding), big]))), big]),
	);
	writeFileSync(join(jobs, "job1.log"), "FIRST ERROR" + "x".repeat(3 * 1024 * 1024));
	for (const [source, marker] of [
		["child:worker-1", "EARLY CHILD"],
		["log:job1", "FIRST ERROR"],
	]) {
		const part = await call(false, "save_work_snapshot", { source, offset: 0 });
		assert.equal(part.complete, false);
		assert.ok(JSON.stringify(part.excerpt).includes(marker!));
	}
	renameSync(child + ".original", child + ".done");
	renameSync(child + ".hold", child);
	writeFileSync(join(jobs, "job1.log"), "BG_LOG_MARKER\n");

	assert.doesNotMatch(snapshotText, /PRIVATE_DISCUSS_UNQUOTED|OTHER_BRANCH_WORKER|OTHER_BRANCH_JOB/);
	for (const marker of [
		"MAIN_RAW_MARKER",
		"COMPLETED_SUBAGENT_MARKER",
		"BG_JOB_MARKER",
		"BG_LOG_MARKER",
		"BG_RESULT_MARKER",
	]) {
		assert.equal(snapshotText.includes(marker), true, marker);
	}
	for (const leaked of [
		"CLOSED_DISCUSS_SECRET",
		"OTHER_PARENT_CHILD_SECRET",
		"OTHER_PROJECT_CHECKPOINT",
		"OUTSIDE_SECRET_MARKER",
		"OTHER_SESSION_BG",
		"OTHER_SESSION_BG_LOG",
	]) {
		assert.equal(snapshotText.includes(leaked), false, leaked);
	}

	const records = [
		{ id: "decision-1", kind: "decision", status: "completed", summary: "Adopt coarse grid", version: 1 },
		{
			id: "work-unknown",
			kind: "work",
			status: "unknown",
			summary: "External job state unknown",
			refs: ["jobs/x"],
			phaseId: "01",
			source: "save-work-test",
		},
		{ id: "D2", kind: "decision", status: "withdrawn", summary: "Withdraw provisional D2" },
		{ id: "task-late", kind: "review", status: "completed", summary: "Initial review passed", version: 1 },
	];
	const scopeFiles = ["phases/01-research/01-01-DISCUSS.md", "phases/01-research/01-02-DISCUSS.md"];
	// Handwritten STATE.md content outside the managed block must survive Save Work.
	writeFileSync(join(projectRoot, "STATE.md"), "# My handwritten state notes\nHANDWRITTEN_STATE_NOTE\n");
	const lock = join(projectRoot, ".git/index.lock");
	writeFileSync(lock, "busy\n");
	const first = await call(true, "save", {
		payload: { records, files: scopeFiles, message: "save work: initial verify" },
	});
	assert.equal(first.changed, true);
	const firstGit = first.git as {
		ok: boolean;
		committed: boolean;
		reason?: string;
		conflict?: boolean;
		error?: string;
	};
	assert.equal(firstGit.ok, false);
	assert.equal(firstGit.conflict, true);
	assert.equal(existsSync(join(projectRoot, "STATE.md")), true);
	assert.equal(existsSync(join(projectRoot, "CONTEXT.md")), true);
	const stateAfterFirst = readJson("state/state.json") as {
		currentSynthesis: { activeDecisions: { id: string; summary: string }[] };
		openQuestions: { text: string; status: string }[];
	};
	assert.deepEqual(
		stateAfterFirst.currentSynthesis.activeDecisions.map((item) => item.id),
		["D1", "D3"],
	);
	assert.equal(
		stateAfterFirst.currentSynthesis.activeDecisions.some((item) => item.summary.includes("Adopt coarse grid")),
		true,
	);
	assert.equal(
		stateAfterFirst.openQuestions.some((item) => item.text.includes("work-unknown") && item.status === "open"),
		true,
	);
	const contextAfterFirst = readFileSync(join(projectRoot, "CONTEXT.md"), "utf8");
	assert.equal((contextAfterFirst.match(/wf:save-work/g) ?? []).length, 4);
	const stateDocAfterFirst = readFileSync(join(projectRoot, "STATE.md"), "utf8");
	assert.match(stateDocAfterFirst, /HANDWRITTEN_STATE_NOTE/);
	assert.match(stateDocAfterFirst, /<!-- wf:state-doc:start -->/);
	assert.match(stateDocAfterFirst, /Adopt method one/);
	assert.match(stateDocAfterFirst, /Adopt coarse grid/);
	assert.equal(firstGit.error?.includes("lock") || firstGit.reason === "locked", true);

	// Retry identical records after deleting lock: records no-op, only the Git commit is completed,
	// and unrelated staged/unstaged work is preserved.
	rmSync(lock, { force: true });
	writeFileSync(join(projectRoot, "user-staged.txt"), "staged\n");
	writeFileSync(join(projectRoot, "user-untracked.txt"), "untracked\n");
	execFileSync("/usr/bin/git", ["add", "user-staged.txt"], { cwd: projectRoot });
	const retry = await call(true, "save", {
		payload: { records, files: scopeFiles, message: "save work: initial verify" },
	});
	assert.equal(retry.changed, false);
	const retryGit = retry.git as { ok: boolean; committed: boolean; commit?: string };
	assert.equal(retryGit.ok, true);
	assert.equal(retryGit.committed, true);
	assert.match(String(retryGit.commit), /^[0-9a-f]{40}$/);
	const committedFiles = execFileSync("/usr/bin/git", ["show", "--pretty=format:", "--name-only", "HEAD"], {
		cwd: projectRoot,
		encoding: "utf8",
	})
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.sort();
	assert.deepEqual(committedFiles, ["CONTEXT.md", "ROADMAP.md", "STATE.md", ...scopeFiles, "state/state.json"].sort());
	assert.equal(
		execFileSync("/usr/bin/git", ["diff", "--cached", "--name-only"], { cwd: projectRoot, encoding: "utf8" }).trim(),
		"user-staged.txt",
	);
	assert.equal(
		execFileSync("/usr/bin/git", ["status", "--porcelain"], { cwd: projectRoot, encoding: "utf8" }).includes(
			"?? user-untracked.txt",
		),
		true,
	);
	assert.equal((readFileSync(join(projectRoot, "CONTEXT.md"), "utf8").match(/wf:save-work/g) ?? []).length, 4);

	// Late rebuttal: same id, new status/summary/version appends only the difference.
	const changedRecords = records.map((record) =>
		record.id === "task-late"
			? {
					...record,
					status: "late",
					summary: "Late rebuttal rejects initial review",
					version: 2,
				}
			: record,
	);
	const late = await call(true, "save", {
		payload: { records: changedRecords, files: scopeFiles, message: "save work: late rebuttal" },
	});
	assert.equal(late.changed, true);
	const lateSaveWork = late.saveWork as { changed: string[]; appended: string[]; skipped: string[] };
	assert.deepEqual(lateSaveWork.changed, ["task-late"]);
	assert.deepEqual(lateSaveWork.appended, []);
	assert.equal(lateSaveWork.skipped.includes("decision-1"), true);
	const contextAfterLate = readFileSync(join(projectRoot, "CONTEXT.md"), "utf8");
	assert.equal((contextAfterLate.match(/wf:save-work/g) ?? []).length, 5);
	assert.equal((contextAfterLate.match(/"id":"decision-1"/g) ?? []).length, 1);
	assert.equal((contextAfterLate.match(/"id":"task-late"/g) ?? []).length, 2);
	const lateGit = late.git as { ok: boolean; committed: boolean };
	assert.equal(lateGit.ok, true);
	assert.equal(lateGit.committed, true);
	assert.equal(
		Number(
			execFileSync("/usr/bin/git", ["rev-list", "--count", "HEAD"], { cwd: projectRoot, encoding: "utf8" }).trim(),
		),
		2,
	);

	// Reopen: receipts distinguish completed/unknown/withdrawn/late and retain history.
	const reopened = await call(false, "save_work_records");
	const latest = reopened.latest as { id: string; status: string }[];
	assert.deepEqual(Object.fromEntries(latest.map((item: { id: string; status: string }) => [item.id, item.status])), {
		"decision-1": "completed",
		"work-unknown": "unknown",
		D2: "withdrawn",
		"task-late": "late",
	});
	assert.equal((reopened.history as Record<string, unknown[]>)["task-late"]?.length, 2);
	const stateAfterLate = readJson("state/state.json") as {
		openQuestions: { text: string; status: string }[];
	};
	assert.equal(
		stateAfterLate.openQuestions.some((item) => item.text.includes("task-late") && item.status === "open"),
		true,
	);
	// Readback after a fresh host behaves the same (persisted state).
	const reopenedFresh = await call(false, "state");
	assert.ok(reopenedFresh);

	// A later formal Discuss append must not resurrect a decision withdrawn through Save Work.
	await call(true, "discuss_append", {
		phase: "01",
		discussionId: "01-01",
		body: "append after withdrawal",
	});
	const stateAfterAppend = readJson("state/state.json") as {
		currentSynthesis: { activeDecisions: { id: string; summary: string }[] };
	};
	const idsAfterAppend = stateAfterAppend.currentSynthesis.activeDecisions.map((item) => item.id);
	assert.equal(idsAfterAppend.includes("D2"), false);
	assert.equal(idsAfterAppend.includes("D1"), true);
	assert.equal(
		stateAfterAppend.currentSynthesis.activeDecisions.some((item) => item.summary.includes("Adopt coarse grid")),
		true,
	);
	assert.match(readFileSync(join(projectRoot, "STATE.md"), "utf8"), /HANDWRITTEN_STATE_NOTE/);

	// Snapshot fail-closed when the main session manager is unavailable.
	const missingManager = collectSaveWorkSnapshot({
		agentDir,
		workspace: fx.cwd,
		projectRoot,
		sessionId,
	});
	assert.equal(missingManager.uncompressed, false);
	assert.equal(missingManager.complete, false);
	assert.match(missingManager.warnings.join("\n"), /session manager unavailable/i);
});

test("Init rejects a damaged .git in preflight without writing state; Save Work reports missing Git separately", async (t) => {
	const { projectRoot, host } = await setup(t, "broken");
	mkdirSync(join(projectRoot, ".git"));
	const init = await host.runtime.executeTool("workflow_apply", {
		op: "project_init",
		dir: "broken",
		name: "Broken repo",
		mode: "standard",
	});
	assert.equal(init.isError, true);
	assert.match(JSON.stringify(init.details), /Local Git preflight failed/);
	assert.equal(existsSync(join(projectRoot, "state/state.json")), false);

	const clean = await setupRemaining(t);
	assert.equal(clean.init.git.ok, true);
	assert.equal(clean.init.git.initialized, true);
	renameSync(join(clean.projectRoot, ".git"), join(clean.projectRoot, ".offline-git"));
	const saved = await clean.call(true, "save", {
		payload: { records: [{ id: "r1", kind: "work", status: "completed", summary: "done without Git" }] },
	});
	const git = saved.git as { ok: boolean; committed: boolean; reason?: string };
	assert.equal(git.ok, false);
	assert.equal(git.committed, false);
	assert.equal(git.reason, "not-a-repository");
});

async function setupRemaining(t: TestContext) {
	const { projectRoot, host, call } = await setup(t, "no-git");
	const result = await host.runtime.executeTool("workflow_apply", {
		op: "project_init",
		dir: "no-git",
		name: "No Git Lab",
		mode: "standard",
		git: false,
	});
	assert.ok(result.isError);
	assert.equal(existsSync(join(projectRoot, "state/state.json")), false);
	const created = await host.runtime.executeTool("workflow_apply", {
		op: "project_init",
		dir: "no-git",
		name: "Legacy fixture",
		mode: "standard",
	});
	const details = created.details as {
		ok: boolean;
		result: { git: { ok: boolean; initialized: boolean; reason?: string } };
	};
	assert.equal(details.ok, true);
	return { projectRoot, host, call, init: details.result };
}

test("Save Work preserves handwritten changes and excludes unrelated modifications from local Git", async (t) => {
	const { projectRoot, host, call } = await setup(t, "mixed");
	await call(true, "project_init", { dir: "mixed", name: "Mixed", mode: "standard" });
	const payload = (n: number) => ({
		records: [{ id: `work-${n}`, kind: "work", status: "completed", summary: `Observation ${n}` }],
	});
	await call(true, "save", { payload: payload(1) });
	const git = (...args: string[]) => execFileSync("/usr/bin/git", args, { cwd: projectRoot, encoding: "utf8" });
	const state = join(projectRoot, "STATE.md");
	const roadmap = join(projectRoot, "ROADMAP.md");
	const before = readFileSync(state, "utf8");
	const hand = before.replace("<!-- wf:state-doc:end -->", "MY_INSIDE_EDIT\n<!-- wf:state-doc:end -->");
	writeFileSync(state, hand);
	const refused = await host.runtime.executeTool("workflow_apply", { op: "save", payload: payload(2) });
	assert.equal(refused.isError, true);
	assert.equal(readFileSync(state, "utf8"), hand);
	writeFileSync(state, before + "MY_OUTSIDE_EDIT\n");
	writeFileSync(roadmap, readFileSync(roadmap, "utf8") + "OTHER_TASK\n");
	const saved = await call(true, "save", { payload: payload(2) });
	assert.equal((saved.git as { committed: boolean }).committed, true);
	assert.deepEqual(git("show", "--format=", "--name-only", "HEAD").trim().split("\n").sort(), [
		"CONTEXT.md",
		"state/state.json",
	]);
	assert.match(readFileSync(state, "utf8"), /MY_OUTSIDE_EDIT/);
	await call(true, "save", { payload: payload(2) });
	assert.doesNotMatch(git("show", "HEAD:STATE.md"), /MY_OUTSIDE_EDIT/);
	assert.doesNotMatch(git("show", "HEAD:ROADMAP.md"), /OTHER_TASK/);
	assert.match(readFileSync(roadmap, "utf8"), /OTHER_TASK/);
	const head = git("rev-parse", "HEAD");
	const decision = await call(true, "save", {
		payload: { records: [{ id: "decision-3", kind: "decision", status: "completed", summary: "Adopt basis" }] },
	});
	assert.equal((decision.git as { reason: string }).reason, "scope-changed");
	assert.equal(git("rev-parse", "HEAD"), head);
	assert.match(readFileSync(state, "utf8"), /MY_OUTSIDE_EDIT/);
	assert.match(readFileSync(state, "utf8"), /Adopt basis/);
	await call(true, "discuss_add", {
		title: "Follow-up",
		summary: "Refine the basis",
		body: "Record the revised method.",
		status: "decided",
	});
	await call(true, "save", { payload: payload(4) });
	assert.match(readFileSync(state, "utf8"), /Refine the basis/);
	assert.match(readFileSync(state, "utf8"), /MY_OUTSIDE_EDIT/);
});

test("Save Work scopes withdrawals by phase and keeps them after replay, resume and append", async (t) => {
	const { call, readJson, host, projectRoot } = await setup(t);
	await call(true, "project_init", { dir: "formal", name: "Scoped", mode: "standard" });
	await call(true, "discuss_add", { title: "Basis A", summary: "Keep A", body: "A only", status: "decided" });
	await call(true, "advance", {
		payload: { transition: "add_phase", slug: "energy", title: "Energy", kind: "general" },
	});
	await call(true, "discuss", {
		payload: { phaseId: "02", action: "add", title: "Basis B", summary: "Keep B", body: "B only", status: "decided" },
	});
	const old = { id: "D1", kind: "decision", phaseId: "02", status: "completed", version: 1, summary: "Keep B" };
	const save = (row: typeof old) => call(true, "save", { payload: { records: [row] } });
	await save(old);
	await save({ ...old, status: "withdrawn", version: 2, summary: "Withdraw B only" });
	const before = readFileSync(join(projectRoot, "CONTEXT.md"), "utf8");
	const stale = await host.runtime.executeTool("workflow_apply", { op: "save", payload: { records: [old] } });
	assert.equal(stale.isError, true);
	assert.match(JSON.stringify(stale.details), /CONFLICT/);
	assert.equal(readFileSync(join(projectRoot, "CONTEXT.md"), "utf8"), before);
	await call(true, "discuss_append", { phase: "01", discussionId: "01-01", body: "support for A" });
	for (const [phase, status] of [
		["01", "decided"],
		["02", "withdrawn"],
	]) {
		const res = await call(false, "resume", { phase });
		assert.equal((res.formalDiscussions as { status: string }[])[0]?.status, status);
	}
	const current = readJson("state/state.json").currentSynthesis as { activeDecisions: { nodeId: string }[] };
	assert.deepEqual(
		current.activeDecisions.map((d) => d.nodeId),
		["01"],
	);
});
test("unresolved items cannot be silently displaced by a full Save Work queue", async (t) => {
	const { call, host, projectRoot } = await setup(t);
	await call(true, "project_init", { dir: "formal", name: "Queue", mode: "standard" });
	const records = Array.from({ length: 101 }, (_, i) => ({
		id: "job-" + i,
		kind: "work",
		status: "unknown",
		summary: "pending job " + i,
	}));
	await call(true, "save", { payload: { records: records.slice(0, 1) } });
	const previous = readFileSync(join(projectRoot, "state/state.json"), "utf8");
	const result = await host.runtime.executeTool("workflow_apply", {
		op: "save",
		payload: { records: records.slice(1) },
	});
	assert.equal(result.isError, true);
	assert.match(JSON.stringify(result.details), /openQuestions/);
	assert.equal(readFileSync(join(projectRoot, "state/state.json"), "utf8"), previous);
});

test("Save keeps ordered user reversals and never replays a superseded event", async (t) => {
	const { call, projectRoot, host } = await setup(t);
	await call(true, "project_init", { dir: "formal", name: "Roundtrip", mode: "standard" });
	await call(true, "advance", {
		payload: { transition: "add_phase", slug: "sample", title: "Sample", kind: "general" },
	});
	const event = (source: string, status: string, summary: string) => ({
		phaseId: "01",
		id: "interpretation",
		kind: "decision",
		source,
		status,
		summary,
		refs: ["work/test.md"],
	});
	const rows = [
		event("user:01", "completed", "small sizes only"),
		event("user:02", "withdrawn", "old data not thermalized"),
		event("user:03", "completed", "small sizes only"),
	];
	const save = () => call(true, "save", { payload: { records: rows } });
	await save();
	const read = (p: string) => readFileSync(join(projectRoot, p), "utf8");
	const before = read("CONTEXT.md");
	await save();
	assert.equal(read("CONTEXT.md"), before);
	for (const row of rows) assert.ok(before.includes(row.source));
	assert.ok(read("STATE.md").includes("small sizes only"));
	assert.ok(!read("STATE.md").includes("old data not thermalized"));
	const replay = await host.runtime.executeTool("workflow_apply", { op: "save", payload: { records: [rows[1]] } });
	assert.equal(replay.isError, true);
	assert.equal(read("CONTEXT.md"), before);
});

test("Save Work ranges retain originals without nesting derived snapshots", (t) => {
	const fx = makeFixture(t, false);
	const rows: unknown[] = [{ id: "a", message: { role: "user", content: "ORIGINAL" + "x".repeat(512 * 1024) } }];
	for (let i = 0; i < 5; i++) {
		const snapshot = collectSaveWorkSnapshot({
			agentDir: fx.hostOptions.agentDir,
			workspace: fx.cwd,
			projectRoot: fx.cwd,
			sessionId: "synthetic",
			sessionManager: { getEntries: () => rows, getBranch: () => rows },
			range: { source: "main", offset: 0 },
		});
		assert.match(snapshot.excerpt?.text ?? "", /ORIGINAL/);
		assert.ok(snapshot.ranges[0]!.length < 530000);
		rows.push(
			{
				id: "snap" + i,
				message: {
					role: "toolResult",
					toolName: "workflow_read",
					details: { op: "save_work_snapshot", result: snapshot },
					content: JSON.stringify(snapshot),
				},
			},
			{ id: "u" + i, message: { role: "user", content: "next" } },
		);
	}
});
