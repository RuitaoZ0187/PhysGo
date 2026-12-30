import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { DialogRequest, ToolApprovalRequest, ToolResult } from "@physgo/contracts";
import { pendingSaveDecision, readSavedState } from "@physgo/workflow";
import { validateApplyToolInput } from "../../features/workflow/src/host/contract.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost } from "../src/host.ts";

type Payload = Record<string, unknown>;

type Envelope =
	| {
			ok: true;
			op: string;
			outcome: string;
			readOnly: boolean;
			write?: boolean;
			result: unknown;
			warnings?: string[];
	  }
	| {
			ok: false;
			op: string;
			outcome: string;
			readOnly: boolean;
			write?: boolean;
			error: { code: string; message: string };
	  };

function envelope(response: ToolResult): Envelope {
	const value = response.details as Envelope | undefined;
	assert.ok(value, JSON.stringify(response));
	assert.equal(response.isError === true, !value.ok, JSON.stringify(response));
	return value;
}

async function harness(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "stage3-review-host-"));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const project = join(cwd, "research");
	const compute = join(cwd, "compute");
	for (const directory of [project, compute, agentDir, homeDir, tmpDir]) {
		mkdirSync(directory, { recursive: true });
	}
	const cfg = join(agentDir, "workflow.json");
	writeFileSync(cfg, JSON.stringify({ schemaVersion: 3, projectRoot: project }));
	const permissions: ToolApprovalRequest[] = [];
	const confirmations: DialogRequest[] = [];
	let nextAction: "approve" | "deny" = "approve";
	const host = await createRuntimeHost({
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
		workflow: "local",
		workflowWriteRoot: compute,
		session: { tools: ["workflow_read", "workflow_apply"] },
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
				assert.equal(request.kind, "workflow_apply");
				confirmations.push(request);
				return { requestId: request.requestId, action: nextAction };
			},
		},
	});
	t.after(() => {
		host.dispose();
		rmSync(root, { recursive: true, force: true });
	});

	async function apply(op: string, payload: Payload, action: "approve" | "deny" = "approve"): Promise<Envelope> {
		nextAction = action;
		return envelope(await host.runtime.executeTool("workflow_apply", { op, payload }));
	}

	function prepareReviewProject(): void {
		seedProject(project);
		const statePath = join(project, "state", "state.json");
		const state = JSON.parse(readFileSync(statePath, "utf8")) as Payload;
		const workflow = state.workflow as { nodes: Payload[] };
		const node = workflow.nodes[0] as Payload;
		state.focus = { nodeId: "01" };
		node.status = "in_review";
		const keyInfo = node.keyInfo as Payload;
		keyInfo.planState = "done";
		keyInfo.currentPlan = "01-01";
		writeFileSync(statePath, JSON.stringify(state, null, 2));
		const workDir = join(project, "phases", "01-energy", "work");
		mkdirSync(workDir, { recursive: true });
		writeFileSync(join(workDir, "result.txt"), "result");
	}

	return { root, project, permissions, confirmations, apply, prepareReviewProject };
}

test("stage3 review host contract whitelists new review/close/record fields and rejects unknown ones", () => {
	const review = validateApplyToolInput({
		op: "review",
		payload: {
			action: "verify",
			phaseId: "01",
			criteria: [{ criterion_id: "C1", criterion: "compare", evidence: ["phases/01-energy/work/result.txt"] }],
			evidence: ["phases/01-energy/work/result.txt"],
			verdict: "pass",
			planCriteria: ["C1"],
			provenance: {
				reviewerDispatchId: "dispatch-1",
				reviewMode: "new",
				independenceClaimed: false,
				sameSource: true,
			},
			limitations: ["coarse grid only"],
			unresolved: ["recheck pending"],
			outcome: "conditional",
			reviewerDispatchId: "dispatch-1",
			reviewMode: "new",
			independenceClaimed: false,
			sameSource: true,
			staleReasons: ["prior content revision"],
		},
	});
	assert.equal(review.ok, true, review.ok ? "" : review.message);

	const close = validateApplyToolInput({
		op: "close",
		payload: {
			phaseId: "01",
			verdict: "pass",
			summary: "close summary",
			acceptanceScope: "limited",
			outcome: "limited",
			limitations: ["coarse grid only"],
			unresolved: ["recheck pending"],
		},
	});
	assert.equal(close.ok, true, close.ok ? "" : close.message);

	const record = validateApplyToolInput({
		op: "record",
		payload: {
			type: "review",
			phaseId: "01",
			summary: "review record",
			outcome: "conditional",
			limitations: ["coarse grid only"],
			unresolved: ["recheck pending"],
			criteria: [{ criterion_id: "C1", criterion: "compare" }],
			planCriteria: ["C1"],
			provenance: { reviewerDispatchId: "dispatch-2", reviewMode: "new" },
			staleReasons: ["prior content revision"],
			reviewerDispatchId: "dispatch-2",
			reviewMode: "new",
			independenceClaimed: false,
			sameSource: true,
		},
	});
	assert.equal(record.ok, true, record.ok ? "" : record.message);

	for (const bad of [
		validateApplyToolInput({ op: "review", payload: { action: "verify", phaseId: "01", bogusField: true } }),
		validateApplyToolInput({ op: "close", payload: { phaseId: "01", bogusField: true } }),
		validateApplyToolInput({ op: "record", payload: { type: "review", phaseId: "01", bogusField: true } }),
	]) {
		assert.equal(bad.ok, false);
		if (!bad.ok) assert.equal(bad.code, "INVALID_INPUT");
	}
});

test("stage3 workflow_apply forwards review-ext verify, review record and close new fields end to end", async (t) => {
	const h = await harness(t);
	h.prepareReviewProject();

	const verifyPayload: Payload = {
		action: "verify",
		phaseId: "01",
		criteria: [
			{
				criterion_id: "C1",
				criterion: "compare",
				verdict: "pass",
				evidence: ["phases/01-energy/work/result.txt"],
			},
		],
		verdict: "pass",
		provenance: { reviewMode: "new", independenceClaimed: true, sameSource: false },
		reviewerDispatchId: "host-dispatch-1",
		limitations: ["coarse grid only"],
		unresolved: ["recheck pending"],
		outcome: "conditional",
		planCriteria: ["C1"],
		staleReasons: ["prior content revision"],
	};
	const verifyGates = [h.permissions.length, h.confirmations.length];
	const verifyEnvelope = await h.apply("review", verifyPayload);
	assert.equal(verifyEnvelope.ok, true, JSON.stringify(verifyEnvelope));
	assert.partialDeepStrictEqual(verifyEnvelope, { op: "review", outcome: "committed", write: true });
	assert.equal(h.permissions.length, verifyGates[0] + 1);
	assert.equal(h.confirmations.length, verifyGates[1] + 1);
	assert.match(h.confirmations.at(-1)?.body ?? "", /Preview digest:/);
	const verifyResult = (verifyEnvelope as { result: Payload }).result;
	const verifyReport = verifyResult.report as Payload;
	assert.equal(verifyReport.provenanceVerified, false);
	assert.deepEqual(verifyReport.provenance, {
		reviewerDispatchId: "host-dispatch-1",
		reviewMode: "new",
		independenceClaimed: true,
		sameSource: false,
	});
	assert.deepEqual(verifyReport.limitations, ["coarse grid only"]);
	assert.deepEqual(verifyReport.unresolved, ["recheck pending"]);
	assert.equal(verifyReport.outcome, "conditional");
	assert.deepEqual(verifyReport.planCriteria, ["C1"]);
	assert.deepEqual(verifyReport.staleReasons, ["prior content revision"]);
	assert.equal((verifyReport.criteria as Payload[])[0].evidenceVerified, true);
	assert.ok(
		Array.isArray((verifyEnvelope as { warnings?: string[] }).warnings) &&
			((verifyEnvelope as { warnings?: string[] }).warnings ?? []).some((warning) =>
				/provenance.*not verified/i.test(warning),
			),
	);

	const beforeBadVerifyConfirm = h.confirmations.length;
	const badVerify = await h.apply("review", {
		action: "verify",
		phaseId: "01",
		criteria: [
			{
				criterion_id: "C1",
				criterion: "compare",
				evidence: ["phases/01-energy/work/result.txt"],
			},
		],
		planCriteria: ["C2"],
	});
	assert.equal(badVerify.ok, false);
	assert.equal((badVerify as { error: { code: string } }).error.code, "INVALID_INPUT");
	assert.equal(h.confirmations.length, beforeBadVerifyConfirm);

	const recordPayload: Payload = {
		type: "review",
		phaseId: "01",
		kind: "general",
		verdict: "pass_with_conditions",
		outcome: "conditional",
		summary: "host-recorded conditional review",
		findings: ["coarse grid limitation"],
		uncovered: ["independent recalculation not done"],
		refs: ["phases/01-energy/work/result.txt"],
		limitations: ["record limitation: coarse grid"],
		unresolved: ["record unresolved: recalc"],
		criteria: [
			{
				criterion_id: "C1",
				criterion: "compare",
				verdict: "pass",
				evidence: ["phases/01-energy/work/result.txt"],
			},
		],
		planCriteria: ["C1"],
		provenance: { reviewMode: "new", independenceClaimed: false, sameSource: true },
		reviewerDispatchId: "host-record-dispatch",
		staleReasons: ["record staleness note"],
	};
	const recordGates = [h.permissions.length, h.confirmations.length];
	const recordEnvelope = await h.apply("record", recordPayload);
	assert.equal(recordEnvelope.ok, true, JSON.stringify(recordEnvelope));
	assert.partialDeepStrictEqual(recordEnvelope, { op: "record", outcome: "committed", write: true });
	assert.equal(h.permissions.length, recordGates[0] + 1);
	assert.equal(h.confirmations.length, recordGates[1] + 1);
	const recordResult = (recordEnvelope as { result: Payload }).result;
	const record = recordResult.record as Payload;
	assert.equal(record.outcome, "conditional");
	assert.deepEqual(record.limitations, ["record limitation: coarse grid"]);
	assert.deepEqual(record.unresolved, ["record unresolved: recalc"]);
	assert.deepEqual(record.planCriteria, ["C1"]);
	assert.deepEqual(record.staleReasons, ["record staleness note"]);
	assert.deepEqual(record.provenance, {
		reviewerDispatchId: "host-record-dispatch",
		reviewMode: "new",
		independenceClaimed: false,
		sameSource: true,
	});
	assert.equal(record.provenanceVerified, false);
	assert.ok(
		Array.isArray((recordEnvelope as { warnings?: string[] }).warnings) &&
			((recordEnvelope as { warnings?: string[] }).warnings ?? []).some((warning) =>
				/provenance.*not verified/i.test(warning),
			),
	);

	assert.match(pendingSaveDecision(readSavedState(h.project)) ?? "", /Phase 01 · Plan 01-01/);
	const beforeClosePassConfirm = h.confirmations.length;
	const closePass = await h.apply("close", {
		phaseId: "01",
		summary: "attempt pass",
		verdict: "pass",
		workCompletion: "done",
	});
	assert.equal(closePass.ok, false);
	assert.equal((closePass as { error: { code: string } }).error.code, "CONFLICT");
	assert.equal(h.confirmations.length, beforeClosePassConfirm);

	const closeEnvelope = await h.apply("close", {
		phaseId: "01",
		summary: "host conditional close",
		verdict: "pass_with_conditions",
		acceptanceScope: "none",
		outcome: "limited",
		workCompletion: "done",
	});
	assert.equal(closeEnvelope.ok, true, JSON.stringify(closeEnvelope));
	assert.partialDeepStrictEqual(closeEnvelope, { op: "close", outcome: "committed", write: true });
	const closeResult = (closeEnvelope as { result: Payload }).result;
	assert.match(h.confirmations.at(-1)?.reviewSummary ?? "", /01-01[\s\S]*none[\s\S]*coarse grid[\s\S]*recalc/);
	assert.equal(closeResult.status, "accepted");
	assert.equal(pendingSaveDecision(readSavedState(h.project)), undefined);
	assert.equal(closeResult.acceptanceScope, "none");
	assert.equal(closeResult.outcome, "limited");
	assert.deepEqual(closeResult.limitations, ["record limitation: coarse grid"]);
	assert.deepEqual(closeResult.unresolved, ["record unresolved: recalc"]);
	const closeFile = JSON.parse(readFileSync(join(h.project, "phases", "01-energy", "CLOSE.json"), "utf8")) as Payload;
	assert.equal(closeFile.acceptanceScope, "none");
	assert.equal(closeFile.outcome, "limited");
	assert.deepEqual(closeFile.limitations, ["record limitation: coarse grid"]);
	assert.deepEqual(closeFile.unresolved, ["record unresolved: recalc"]);
	const summaryText = readFileSync(join(h.project, "phases", "01-energy", "01-SUMMARY.md"), "utf8");
	assert.match(summaryText, /record limitation: coarse grid/);
	assert.match(summaryText, /record unresolved: recalc/);
	assert.match(summaryText, /Acceptance scope: none/);
	assert.match(summaryText, /Outcome: limited/);
});
