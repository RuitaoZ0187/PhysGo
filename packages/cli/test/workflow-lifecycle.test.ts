import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import type { DialogRequest, ToolApprovalRequest, ToolResult } from "@physgo/contracts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost } from "../src/host.ts";

const readTool = "workflow_read";
const applyTool = "workflow_apply";
const statePath = "state/state.json";
const phaseId = "01";
const phaseDir = "phases/01-energy";
const planPath = `${phaseDir}/01-01-PLAN.md`;
const resultPath = "records/R1.json";
const closePath = `${phaseDir}/CLOSE.json`;
const summaryPath = `${phaseDir}/01-SUMMARY.md`;
const stubPath = `${phaseDir}/ARCHIVED.md`;
const title = "Energy convergence";
const projectName = "Synthetic W3 project";
const recordDescription = "The coarse grid does not meet the convergence criterion.";
const summary = "# Summary\nThe coarse grid fails the stated error bound.\n";
const closePayload = {
	phaseId,
	workCompletion: "done",
	summaryMarkdown: summary,
	science: {
		assessment: "refuted",
		summary: recordDescription,
		limits: ["coarse grid only"],
		evidenceRefs: [{ kind: "file", ref: resultPath }],
	},
};

type Payload = Record<string, unknown>;
type Envelope =
	| { ok: true; op: string; outcome: string; readOnly: boolean; write?: boolean; result: unknown }
	| {
			ok: false;
			op: string;
			outcome: string;
			readOnly: boolean;
			write?: boolean;
			error: { code: string; message: string };
	  };

function snapshot(root: string) {
	const paths = [
		root,
		...readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => join(entry.parentPath, entry.name)),
	];
	return paths.sort().map((path) => {
		const stat = lstatSync(path, { bigint: true });
		assert.ok(stat.isDirectory() || stat.isFile(), path);
		const hash = stat.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
		return [relative(root, path), stat.mode, stat.mtimeNs, hash];
	});
}

function envelope(response: ToolResult): Envelope {
	const value = response.details as Envelope | undefined;
	assert.ok(value, JSON.stringify(response));
	assert.equal(response.isError === true, !value.ok, JSON.stringify(response));
	return value;
}

async function harness(t: TestContext, version: 2 | 3 = 3) {
	const root = mkdtempSync(join(tmpdir(), "workflow-lifecycle-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const project = join(cwd, "research");
	const compute = join(cwd, "compute");
	for (const directory of [project, compute, agentDir, homeDir, tmpDir]) mkdirSync(directory, { recursive: true });
	const cfg = join(agentDir, "workflow.json");
	writeFileSync(cfg, JSON.stringify({ schemaVersion: version, projectRoot: project }));
	const permissions: ToolApprovalRequest[] = [];
	const confirmations: DialogRequest[] = [];
	let nextAction: "approve" | "deny" = "approve";
	let previewTree = snapshot(cwd);
	const host = await createRuntimeHost({
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
		workflow: "local",
		workflowWriteRoot: compute,
		session: { tools: [readTool, applyTool, "write"] },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "synthetic fixture" }),
		approvalPort: {
			async requestApproval(request) {
				permissions.push(request);
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				assert.equal(request.kind, applyTool);
				confirmations.push(request);
				assert.deepEqual(snapshot(cwd), previewTree, "Workflow preview must leave the workspace unchanged");
				return { requestId: request.requestId, action: nextAction };
			},
		},
	});
	t.after(() => host.dispose());

	async function apply(op: string, payload: Payload, action: "approve" | "deny" = "approve"): Promise<Envelope> {
		previewTree = snapshot(cwd);
		nextAction = action;
		return envelope(await host.runtime.executeTool(applyTool, { op, payload }));
	}

	async function committed(op: string, payload: Payload): Promise<unknown> {
		const gates = [permissions.length, confirmations.length];
		const value = await apply(op, payload);
		assert.ok(value.ok, JSON.stringify(value));
		assert.partialDeepStrictEqual(value, { op, outcome: "committed", readOnly: false, write: true });
		assert.equal(permissions.length, gates[0] + 1);
		assert.equal(confirmations.length, gates[1] + 1);
		assert.match(confirmations.at(-1)?.body ?? "", /Preview digest:/);
		return value.result;
	}

	async function rejected(
		op: string,
		payload: Payload,
		options: { code: string | RegExp; action?: "deny"; message?: RegExp },
	) {
		const before = snapshot(cwd);
		const gates = confirmations.length;
		const value = await apply(op, payload, options.action);
		assert.ok(!value.ok, JSON.stringify(value));
		assert.equal(value.outcome, "not_committed");
		if (typeof options.code === "string") assert.equal(value.error.code, options.code);
		else assert.match(value.error.code, options.code);
		if (options.message) assert.match(value.error.message, options.message);
		assert.equal(confirmations.length, gates + (options.action === "deny" ? 1 : 0));
		assert.deepEqual(snapshot(cwd), before, `Rejected ${op} must leave the tree unchanged`);
	}

	async function read(op: string, payload: Payload): Promise<Envelope> {
		const before = snapshot(cwd);
		const gates = [permissions.length, confirmations.length];
		const value = envelope(await host.runtime.executeTool(readTool, { op, payload }));
		assert.deepEqual(snapshot(cwd), before, `${op} is read-only`);
		assert.deepEqual([permissions.length, confirmations.length], gates);
		assert.equal(value.readOnly, true);
		return value;
	}

	async function inspected(op: string, payload: Payload): Promise<unknown> {
		const value = await read(op, payload);
		assert.ok(value.ok, JSON.stringify(value));
		assert.equal(value.outcome, "read_only");
		return value.result;
	}

	function projectText(path: string) {
		return readFileSync(join(project, path), "utf8");
	}
	function exists(path: string) {
		return existsSync(join(project, path));
	}
	return {
		cwd,
		cfg,
		project,
		compute,
		host,
		confirmations,
		committed,
		rejected,
		read,
		inspected,
		projectText,
		exists,
	};
}

test("W3 G10: init, advance, record, reject stale review, close and verify archive round trip", async (t) => {
	const h = await harness(t);
	const init = { project: { name: projectName, mode: "standard" } };
	assert.partialDeepStrictEqual(await h.read("resume", {}), { ok: false, error: { code: "NOT_FOUND" } });
	assert.deepEqual(readdirSync(h.project), []);
	assert.partialDeepStrictEqual(await h.committed("init", init), { statePath, created: true });
	assert.partialDeepStrictEqual(await h.inspected("inspect", { target: "state" }), {
		state: { schemaVersion: "pg-state-1", project: { name: projectName }, workflow: { nodes: [] } },
	});
	await h.rejected("init", init, { code: "CONFLICT" });

	const draft = "# Plan\nCompare the coarse grid against the reference.\n";
	await h.committed("plan", {
		phaseId,
		phase: { slug: "energy", title, kind: "general" },
		targetPlanState: "draft",
		content: draft,
	});
	assert.equal(h.projectText(planPath), draft);
	await h.committed("discuss", {
		action: "add",
		phaseId,
		title: "Frozen question",
		summary: "Check coarse grid",
		body: "Preserve this question.",
	});
	assert.partialDeepStrictEqual(await h.inspected("inspect", { target: "phase", phaseId }), {
		phase: { id: phaseId, title, status: "planned" },
		currentPlan: { planId: "01-01", planState: "draft", path: planPath },
	});
	await h.rejected(
		"advance",
		{ phaseId, transition: "start" },
		{ code: /CONFLICT|INVALID_TRANSITION|INVALID_INPUT/, message: /approv|draft/i },
	);
	await h.committed("plan", { phaseId, targetPlanState: "approved" });
	assert.partialDeepStrictEqual(await h.committed("advance", { phaseId, transition: "start" }), {
		toStatus: "active",
		toPlanState: "running",
	});
	assert.partialDeepStrictEqual(
		await h.committed("record", {
			type: "negative",
			phaseId,
			description: recordDescription,
			units: "dimensionless",
			validity: "coarse grid only",
			select: true,
		}),
		{ targetPath: resultPath, recordId: "R1" },
	);
	assert.partialDeepStrictEqual(await h.committed("advance", { phaseId, transition: "complete" }), {
		toPlanState: "done",
	});
	assert.partialDeepStrictEqual(await h.committed("advance", { phaseId, transition: "enter_review" }), {
		toStatus: "in_review",
	});
	assert.partialDeepStrictEqual(await h.inspected("review", { phaseId }), {
		phaseId,
		advisory: true,
		acceptance: false,
		reviewExists: false,
	});

	const review = {
		type: "review",
		phaseId,
		kind: "general",
		verdict: "negative",
		summary: "The coarse-grid test is refuted within its stated limits.",
		findings: ["The recorded convergence result is negative."],
		uncovered: ["Independent recalculation not performed."],
		refs: [resultPath, planPath],
	};
	await h.committed("record", review);
	const originalReview = (await h.inspected("review", { phaseId })) as { latestReviewRecord: { contentHash: string } };
	assert.partialDeepStrictEqual(originalReview, { latestReviewStale: false, reviewExists: true, acceptance: false });
	const editedPlan = `${draft}\nThe researcher amended the error comparison after this review.\n`;
	writeFileSync(join(h.project, planPath), editedPlan);
	assert.partialDeepStrictEqual(await h.inspected("review", { phaseId }), {
		latestReviewStale: true,
		acceptance: false,
	});
	await h.rejected("close", closePayload, { code: "CONFLICT", message: /review.*(stale|contentHash)/i });
	assert.equal(h.exists(closePath), false);
	assert.equal(h.projectText(planPath), editedPlan);
	await h.committed("record", {
		...review,
		summary: "Re-reviewed the revised plan and its negative convergence finding.",
	});
	const freshReview = (await h.inspected("review", { phaseId })) as { latestReviewRecord: { contentHash: string } };
	assert.partialDeepStrictEqual(freshReview, { latestReviewStale: false, acceptance: false });
	assert.notEqual(freshReview.latestReviewRecord.contentHash, originalReview.latestReviewRecord.contentHash);
	await h.rejected("close", closePayload, { code: "USER_CANCELLED", action: "deny" });
	assert.equal(h.exists(closePath), false);
	assert.partialDeepStrictEqual(await h.inspected("inspect", { target: "phase", phaseId }), {
		phase: { status: "in_review" },
	});
	assert.partialDeepStrictEqual(await h.committed("close", closePayload), { status: "accepted", verdict: "negative" });
	assert.match(h.confirmations.at(-1)?.body ?? "", /acceptance/i);
	assert.match(h.projectText(summaryPath), /coarse grid fails the stated error bound/);
	const originalClose = h.projectText(closePath);

	const archived = (await h.committed("archive", {
		action: "archive",
		type: "phase",
		phaseId,
		reason: "Accepted synthetic result",
	})) as { packageId: string };
	assert.match(archived.packageId, /^pkg-phase-/);
	assert.partialDeepStrictEqual(await h.inspected("inspect", { target: "phase", phaseId }), {
		phase: { status: "archived" },
		archiveStub: stubPath,
	});
	assert.equal(h.exists(planPath), false);
	assert.partialDeepStrictEqual(await h.inspected("inspect", { target: "archive", action: "list" }), {
		packages: [{ packageId: archived.packageId, phase: phaseId }],
	});
	assert.partialDeepStrictEqual(
		await h.inspected("inspect", { target: "archive", action: "show", packageId: archived.packageId }),
		{
			packageId: archived.packageId,
			type: "phase",
			files: [{ path: planPath }, { path: closePath }],
		},
	);
	assert.partialDeepStrictEqual(
		await h.inspected("inspect", { target: "archive", action: "verify", packageId: archived.packageId }),
		{ ok: true },
	);
	const sealed = snapshot(h.cwd);
	for (const [op, fields, expected] of [
		[
			"resolve_record",
			{ query: "Discuss 01-01" },
			{
				resolved: {
					type: "discuss",
					id: "01-01",
					archived: true,
					packageId: archived.packageId,
					summary: "Check coarse grid",
				},
			},
		],
		["resolve_record", { query: "01-01" }, { ambiguous: true }],
		["archive_list", { packageType: "phase" }, { packages: [{ packageId: archived.packageId }] }],
		["archive_show", { packageId: archived.packageId }, { type: "phase", packageId: archived.packageId }],
		["archive_verify", { packageId: archived.packageId, deep: true }, { ok: true }],
	] as const) {
		const data = envelope(await h.host.runtime.executeTool(readTool, { op, ...fields }));
		assert.ok(data.ok, JSON.stringify(data));
		assert.equal(data.op, op);
		assert.ok(data.readOnly);
		assert.partialDeepStrictEqual(data.result, expected);
		assert.deepEqual(snapshot(h.cwd), sealed);
	}
	assert.partialDeepStrictEqual(
		await h.committed("archive", {
			action: "restore",
			packageId: archived.packageId,
			reason: "Read the accepted result in its original location",
		}),
		{ type: "phase", removedStub: true },
	);
	assert.equal(h.exists(stubPath), false);
	assert.equal(h.projectText(planPath), editedPlan);
	assert.equal(h.projectText(closePath), originalClose);
	assert.partialDeepStrictEqual(await h.inspected("inspect", { target: "phase", phaseId }), {
		phase: { status: "accepted" },
	});
	assert.partialDeepStrictEqual(await h.inspected("inspect", { target: "records", phaseId, recordId: "R1" }), {
		records: [{ qualifiedId: "01:R1", recordPath: resultPath, outcome: "negative", units: "dimensionless" }],
	});
});

test("W3 local lifecycle still runs with version 2 configuration", async (t) => {
	const h = await harness(t, 2);
	seedProject(h.project);
	const originalConfig = readFileSync(h.cfg, "utf8");
	assert.partialDeepStrictEqual(await h.inspected("inspect", { target: "phase", phaseId }), {
		currentPlan: { planState: "draft" },
	});
	await h.committed("plan", { phaseId, targetPlanState: "approved" });
	assert.partialDeepStrictEqual(await h.committed("advance", { phaseId, transition: "start" }), {
		toPlanState: "running",
	});
	assert.partialDeepStrictEqual(await h.inspected("resume", { phaseId }), {
		phase: { id: phaseId, planState: "running" },
	});
	assert.equal(readFileSync(h.cfg, "utf8"), originalConfig);
});

test("W3 rejects forged approval, outside targets and ordinary writes to managed state", async (t) => {
	const h = await harness(t);
	seedProject(h.project);
	const outside = join(h.cwd, "outside.md");
	writeFileSync(outside, "Unrelated in-workspace fixture.\n");
	await h.rejected(
		"close",
		{ ...closePayload, confirm: { previewDigest: "forged", baseStateHash: "forged" } },
		{ code: "INVALID_INPUT" },
	);
	await h.rejected(
		"save",
		{ phaseId, livingDoc: { relativePath: "../outside.md", fullContent: "Overwritten" } },
		{ code: /PATH_DENIED|INVALID_INPUT/ },
	);
	const before = snapshot(h.cwd);
	const denied = await h.host.runtime.executeTool("write", { path: join(h.project, statePath), content: "{}\n" });
	assert.equal(denied.isError, true, JSON.stringify(denied));
	assert.deepEqual(snapshot(h.cwd), before);
	const computed = join(h.compute, "sample.txt");
	const allowed = await h.host.runtime.executeTool("write", { path: computed, content: "Synthetic calculation\n" });
	assert.notEqual(allowed.isError, true, JSON.stringify(allowed));
	assert.equal(readFileSync(computed, "utf8"), "Synthetic calculation\n");
});
