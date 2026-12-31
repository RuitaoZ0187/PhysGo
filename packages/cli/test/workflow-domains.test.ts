import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolResult } from "@physgo/contracts";
import { LOCAL_ACTIONS } from "../../features/workflow/src/host/tool-schema.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost } from "../src/host.ts";

const phaseId = "01";
const resultPath = "records/R1.json";
const claim = "The coarse-grid forward difference exceeds the prescribed tolerance.";
const checkpoint = "Keep the failed step size for comparison with a finer grid.";
const referenceKey = "SyntheticConvergence2026";
const referenceTitle = "Synthetic finite-difference convergence benchmark";
const readTool = "workflow_read";
const applyTool = "workflow_apply";
const claimPayload = {
	type: "claim-source",
	phaseId,
	claimId: "C1",
	statementId: "S-convergence",
	claim,
	source: referenceKey,
	locator: "Table 2",
	verdict: "supported",
	evidenceRefs: [resultPath],
};

type Payload = Record<string, unknown>;
type Envelope =
	| { ok: true; op: string; outcome: "committed" | "read_only"; readOnly: boolean; result: unknown }
	| { ok: false; op: string; outcome: string; readOnly: boolean; error: { code: string; message: string } };

function sha256(content: Buffer | string) {
	return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function snapshot(root: string) {
	const entries = readdirSync(root, { recursive: true, withFileTypes: true });
	const paths = [root, ...entries.map((entry) => join(entry.parentPath, entry.name))];
	return paths.sort().map((path) => {
		const stat = lstatSync(path, { bigint: true });
		assert.ok(stat.isDirectory() || stat.isFile(), path);
		return [relative(root, path), stat.mode, stat.mtimeNs, stat.isFile() ? sha256(readFileSync(path)) : null];
	});
}

function envelope(result: ToolResult): Envelope {
	const value = result.details as Envelope | undefined;
	assert.ok(value, JSON.stringify(result));
	assert.equal(result.isError === true, !value.ok, JSON.stringify(result));
	return value;
}

async function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "workflow-domains-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const project = join(cwd, "project");
	const work = join(cwd, "work");
	const projectCompute = join(project, "compute-local");
	const materialsRoot = join(cwd, "materials");
	for (const dir of [project, work, projectCompute, materialsRoot, agentDir, homeDir, tmpDir])
		mkdirSync(dir, { recursive: true });
	seedProject(project);
	writeFileSync(
		join(agentDir, "workflow.json"),
		JSON.stringify({
			schemaVersion: 3,
			projectRoot: project,
			materialsRoot,
			computeDirs: [
				{ id: "local", path: work },
				{ id: "project-local", path: projectCompute },
			],
		}),
	);
	let approvals = 0;
	let confirmations = 0;
	let beforePreview: ReturnType<typeof snapshot>;
	const host = await createRuntimeHost({
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
		workflow: "local",
		workflowWriteRoot: work,
		session: { tools: [applyTool, readTool] },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "synthetic fixture" }),
		approvalPort: {
			async requestApproval(request) {
				approvals += 1;
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				confirmations += 1;
				assert.equal(request.kind, applyTool);
				assert.match(request.body ?? "", /Preview digest:/);
				assert.deepEqual(snapshot(cwd), beforePreview, "preview must leave the workspace untouched");
				return { requestId: request.requestId, action: "approve" };
			},
		},
	});
	t.after(() => host.dispose());

	async function apply(op: string, payload: Payload) {
		beforePreview = snapshot(cwd);
		return envelope(await host.runtime.executeTool(applyTool, { op, payload }));
	}

	async function committed(op: string, payload: Payload): Promise<unknown> {
		const before = [approvals, confirmations];
		const value = await apply(op, payload);
		assert.ok(value.ok, JSON.stringify(value));
		assert.partialDeepStrictEqual(value, { op, outcome: "committed", readOnly: false });
		assert.deepEqual(
			[approvals, confirmations],
			before.map((count) => count + 1),
		);
		return value.result;
	}

	async function inspect(target: string, payload: Payload = {}): Promise<unknown> {
		const before = snapshot(cwd);
		const gates = [approvals, confirmations];
		const value = envelope(
			await host.runtime.executeTool(readTool, { op: "inspect", payload: { target, ...payload } }),
		);
		assert.ok(value.ok, JSON.stringify(value));
		assert.partialDeepStrictEqual(value, { outcome: "read_only", readOnly: true });
		assert.deepEqual([approvals, confirmations], gates);
		assert.deepEqual(snapshot(cwd), before);
		return value.result;
	}

	async function denied(
		op: string,
		payload: Payload,
		expectedCode = /DISABLED|INVALID_INPUT/,
	): Promise<Extract<Envelope, { ok: false }>> {
		const before = snapshot(cwd);
		const prior = confirmations;
		const value = await apply(op, payload);
		if (value.ok) assert.fail(JSON.stringify(value));
		assert.equal(value.outcome, "not_committed");
		assert.match(value.error.code, expectedCode);
		assert.equal(confirmations, prior);
		assert.deepEqual(snapshot(cwd), before);
		return value;
	}

	function text(file: string) {
		return readFileSync(join(project, file), "utf8");
	}
	return { host, apply, committed, inspect, denied, text };
}

test("W3 records discussion, checkpoint, source assessment and offline reference with readback", async (t) => {
	const h = await fixture(t);
	const decision = "Use explicit numerical error bounds in the convergence note.";
	assert.partialDeepStrictEqual(
		await h.committed("record", {
			type: "discussion",
			phaseId,
			kind: "decision",
			status: "decided",
			summary: decision,
			reason: "Distinguish a successful process exit from a valid result.",
			scope: "finite differences",
		}),
		{ recordId: "D1" },
	);
	assert.partialDeepStrictEqual(await h.inspect("discussion", { phaseId, currentOnly: true }), {
		current: [{ qualifiedId: "01:D1", status: "decided", summary: decision }],
	});

	await h.committed("plan", { phaseId, targetPlanState: "approved" });
	await h.committed("advance", { phaseId, transition: "start" });
	await h.committed("record", {
		type: "checkpoint",
		phaseId,
		planId: "01-01",
		summary: checkpoint,
		done: ["Recorded failed coarse-grid run"],
		next: ["Compare the finer grid"],
		evidenceRefs: [resultPath],
	});
	const saved = (await h.inspect("records", { phaseId, recordKind: "checkpoint" })) as { content: string };
	assert.partialDeepStrictEqual(saved, {
		kind: "checkpoint",
		exists: true,
		path: "phases/01-energy/work/CHECKPOINTS.md",
	});
	assert.ok(saved.content.includes(checkpoint));
	assert.ok(saved.content.includes("Compare the finer grid"));
	assert.ok(saved.content.includes(resultPath));

	await h.committed("record", {
		type: "reference",
		key: referenceKey,
		metadata: { title: referenceTitle, authors: ["A. Example"], year: 2026, journal: "Synthetic methods notes" },
		notes: "Offline synthetic source.",
	});
	assert.partialDeepStrictEqual(await h.inspect("references"), {
		entries: [{ key: referenceKey, title: referenceTitle, year: 2026 }],
	});
	assert.ok(h.text("references/ref.bib").includes(referenceKey));
	await h.committed("record", claimPayload);
	assert.partialDeepStrictEqual(await h.inspect("records", { phaseId, recordKind: "claim-source", recordId: "C1" }), {
		total: 1,
		records: [
			{
				claimId: "C1",
				statementId: "S-convergence",
				claim,
				source: referenceKey,
				locator: "Table 2",
				verdict: "supported",
			},
		],
	});
});

test("W3 maintain persists local terminology conventions", async (t) => {
	const h = await fixture(t);
	const conventions = {
		terms: [{ prefer: "forward difference", avoid: ["first derivative estimate"] }],
		requiredHeadings: ["Summary"],
	};
	assert.partialDeepStrictEqual(await h.committed("maintain", { action: "set_conventions", conventions }), {
		changed: true,
	});
	assert.partialDeepStrictEqual(await h.inspect("conventions"), {
		exists: true,
		path: "state/conventions.json",
		conventions,
	});
	assert.partialDeepStrictEqual(JSON.parse(h.text("state/conventions.json")), {
		schemaVersion: "pg-conventions-1",
		...conventions,
	});
});

test("W3 content review writes an advisory report without accepting the phase", async (t) => {
	const h = await fixture(t);
	const review = (await h.committed("review", {
		action: "content",
		phaseId,
		summary: "The finite-difference scope is clear.",
		verdict: "pass_with_conditions",
		report: "Keep the explicit coarse-grid limitation.",
	})) as { reportPath: string };
	assert.partialDeepStrictEqual(review, {
		report: { kind: "content", advisory: true, acceptance: false },
		reportPath: "phases/01-energy/reviews/content.json",
	});
	assert.partialDeepStrictEqual(JSON.parse(h.text(review.reportPath)), {
		kind: "content",
		advisory: true,
		acceptance: false,
	});
	assert.partialDeepStrictEqual(await h.inspect("phase", { phaseId }), { phase: { status: "planned" } });
});

test("W3 literature claim report persists the recorded source verdict offline", async (t) => {
	const h = await fixture(t);
	await h.committed("record", claimPayload);
	assert.partialDeepStrictEqual(await h.committed("literature", { action: "claim_report", phaseId }), {
		totalClaims: 1,
		verdictCounts: { supported: 1, contradicted: 0, insufficient: 0, ambiguous: 0 },
	});
	const report = JSON.parse(h.text("phases/01-energy/records/claim-report.json"));
	assert.partialDeepStrictEqual(report, {
		claims: [{ claimId: "C1", source: referenceKey, locator: "Table 2", verdict: "supported" }],
	});
});

test("W3 derivation brief is stored with its host-approved status and read back", async (t) => {
	const h = await fixture(t);
	await h.committed("plan", {
		phaseId: "02",
		phase: { kind: "derivation", slug: "derivation", title: "Finite difference derivation" },
		targetPlanState: "draft",
		content: "# Plan\nDerive the truncation term.\n",
	});
	const brief = [
		"# PHYSICS-BRIEF",
		"",
		"## Problem",
		"Derive the forward difference error.",
		"",
		"## Assumptions",
		"Use a smooth scalar function and h > 0.",
		"",
		"## Route",
		"Expand with Taylor's theorem and divide by h.",
		"",
		"## Pre-registered branches",
		"Compare a quadratic example.",
		"",
		"## Blind boundaries",
		"Use only the stated model and step size.",
		"",
	].join("\n");
	const targetPath = "phases/02-derivation/work/02-01/PHYSICS-BRIEF.md";
	assert.partialDeepStrictEqual(
		await h.committed("derivation", {
			action: "brief",
			phaseId: "02",
			content: brief,
			status: "approved",
			approvalMarker: "user",
		}),
		{
			targetPath,
			status: "approved",
			approvedByUser: true,
		},
	);
	assert.match(h.text(targetPath), /Derive the forward difference error/);
	assert.partialDeepStrictEqual(await h.inspect("derivation", { phaseId: "02" }), {
		target: "derivation",
		brief: { exists: true, status: "approved", approvedByUser: true },
	});
});

test("W3 code plan remains pending and formal approval independently binds execution", async (t) => {
	const h = await fixture(t);
	await h.committed("plan", {
		phaseId: "02",
		phase: { kind: "code", slug: "code", title: "Finite difference code" },
		targetPlanState: "draft",
		content: "# Plan\nDesign an offline grid comparison.\n",
	});
	const content = [
		"# CODE-PLAN",
		"",
		"## Functional Contract",
		"Compute the forward finite difference.",
		"",
		"## Verification Plan",
		"Compare to the exact quadratic derivative.",
		"",
		"## Chunks",
		"1. Parse the step size.",
		"2. Compare measured error to the bound.",
		"",
		"## Stop Conditions",
		"Stop if the validity check fails.",
		"",
		"## Approval",
		"status: pending",
		"",
	].join("\n");
	const targetPath = "phases/02-code/work/02-01/CODE-PLAN.md";
	const planHash = sha256(content);
	assert.partialDeepStrictEqual(await h.committed("code", { action: "plan", phaseId: "02", content }), {
		targetPath,
		planHash,
		approved: false,
	});
	assert.equal(h.text(targetPath), content);
	assert.partialDeepStrictEqual(await h.inspect("code", { phaseId: "02" }), {
		target: "code",
		codePlan: { exists: true, approved: false, planHash },
	});
	await h.committed("plan", { phaseId: "02", targetPlanState: "approved" });
	const recorded = await h.committed("code", {
		phaseId: "02",
		action: "execute",
		entry: { outcome: "provisional", summary: "external synthetic grid comparison", exitCode: 0 },
	});
	assert.partialDeepStrictEqual(recorded, { entry: { planPath: "phases/02-code/02-01-PLAN.md" } });
	assert.equal(h.text(targetPath), content);
});

test("W3 initializes a local manuscript with compilation disabled", async (t) => {
	const h = await fixture(t);
	assert.partialDeepStrictEqual(await h.inspect("manuscript"), { initialized: false });
	const initialized = await h.committed("manuscript", { action: "init_project", title: "Synthetic convergence note" });
	assert.partialDeepStrictEqual(initialized, { changed: true, advisory: true, acceptance: false });
	assert.match(h.text("project/main.tex"), /\\documentclass/);
	assert.partialDeepStrictEqual(await h.inspect("manuscript"), {
		initialized: true,
		compile: { enabled: false },
		layout: { mainTex: { exists: true }, mainBrief: { exists: true }, refBib: { exists: true } },
	});
});

test("W3 unlocked code logic-memory and manuscript backup/restore remain confirmation-gated", async (t) => {
	const h = await fixture(t);
	const memory = "# LOGIC-MEMORY\n\nSynthetic local parameter entry.\n";
	assert.partialDeepStrictEqual(
		await h.committed("code", { action: "logic_memory_apply", computeDir: "project-local", content: memory }),
		{ changed: true },
	);
	assert.partialDeepStrictEqual(await h.inspect("logic-memory", { computeDir: "project-local" }), {
		computeDir: "project-local",
		exists: true,
		content: memory,
	});

	await h.committed("manuscript", { action: "init_project", title: "Unlocked backup fixture" });
	const backup = (await h.committed("manuscript", { action: "backup", notes: "synthetic" })) as {
		backupId?: string;
		files?: unknown[];
	};
	assert.equal(typeof backup.backupId, "string");
	assert.ok((backup.backupId as string).length > 0);
	const restored = await h.apply("manuscript", { action: "restore", backupId: backup.backupId });
	assert.ok(restored.ok, JSON.stringify(restored));
	assert.partialDeepStrictEqual(restored, { op: "manuscript", outcome: "read_only" });
	const restoredResult = restored.ok ? (restored.result as { restored?: string[] }) : undefined;
	assert.ok(Array.isArray(restoredResult?.restored) && restoredResult.restored.includes("project/main.tex"));
});

test("W3 non-product host without a terminal port rejects SSH; state repair stays denied and unlocked code/manuscript actions still fail closed", async (t) => {
	const h = await fixture(t);
	const registered = h.host.runtime.tools.find((tool) => tool.name === applyTool);
	assert.ok(registered);
	const properties = registered.parameters.properties as {
		op: { enum: readonly string[] };
		payload: { description: string };
	};
	const op = properties.op;
	assert.ok(op.enum.includes("connector"));
	assert.ok(!op.enum.includes("materials"));
	assert.deepEqual(LOCAL_ACTIONS.connector, [
		"transfer",
		"status",
		"srvstatus",
		"read",
		"write",
		"upload",
		"download",
		"plan",
		"list_plans",
		"approve",
		"execute",
		"update_md",
		"register_readonly_script",
		"revoke_readonly_script",
		"bind",
		"unbind",
		"push",
		"pull",
		"diff",
		"revoke",
	]);
	assert.deepEqual(LOCAL_ACTIONS.code, [
		"plan",
		"execute",
		"review",
		"logic_memory_preview",
		"logic_memory_apply",
		"logic_memory_backup",
		"logic_memory_restore",
	]);
	assert.ok(["compile", "backup", "restore"].every((action) => LOCAL_ACTIONS.manuscript.includes(action)));
	assert.match(properties.payload.description, /workflow_read op=help query=apply/);
	const guide = await h.host.runtime.executeTool(readTool, { op: "help", query: "apply" });
	assert.ok(!guide.isError);
	const help = JSON.stringify(guide.content);
	assert.match(help, /logic_memory_apply/);
	assert.match(help, /compile/);
	assert.match(help, /not wired in 0\.0\.11/);
	assert.match(help, /list_plans/);
	const removed = await h.host.runtime.executeTool(applyTool, {
		op: "materials",
		payload: { action: "pull", name: "synthetic" },
	});
	assert.equal(removed.isError, true);
	for (const [name, payload] of [
		["connector", { connector: "overleaf", action: "push" }],
		["connector", { connector: "overleaf", action: "status" }],
		["connector", { connector: "git", action: "status" }],
		[
			"connector",
			{
				connector: "ssh",
				action: "upload",
				alias: "lab",
				remotePath: "remote/out.txt",
				localPath: "uploads/sample.txt",
			},
		],
		[
			"connector",
			{ connector: "ssh", action: "plan", planAction: "execute", alias: "lab", commands: [["echo", "x"]] },
		],
		["maintain", { action: "state_repair" }],
	] as const) {
		const denied = await h.denied(name, payload);
		if (
			name === "connector" &&
			"connector" in payload &&
			payload.connector === "ssh" &&
			payload.action === "upload"
		) {
			assert.equal(denied.error?.code, "DISABLED");
			assert.match(
				denied.error?.message ?? "",
				/Terminal SSH alias resolution is unavailable in this host \(workflow\.json\)/,
			);
		}
	}
	const compileDenied = await h.denied("manuscript", { action: "compile" });
	assert.match(compileDenied.error?.message ?? "", /tex connector is disabled|disabled in config/i);
	const logicDenied = await h.denied(
		"code",
		{ action: "logic_memory_apply", computeDir: "not-configured", content: "# LOGIC-MEMORY\n\nDo not persist.\n" },
		/PATH_DENIED/,
	);
	assert.match(logicDenied.error?.message ?? "", /not authorized|computeDir/i);
});
