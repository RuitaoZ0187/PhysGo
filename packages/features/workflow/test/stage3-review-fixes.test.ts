import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyClose, previewClose } from "../src/engine/close/index.ts";
import { withReadRoots, withWriteAccess } from "../src/engine/files.ts";
import {
	applyReviewRecord,
	previewReview,
	previewReviewRecord,
	REVIEW_RECORD_SCHEMA_VERSION,
} from "../src/engine/review/index.ts";
import { applyReviewExt, previewReviewExt } from "../src/engine/review-ext/index.ts";
import { canonicalJson, formatJson, sha256Hex } from "../src/engine/storage/index.ts";
import { seedProject } from "./fixture.ts";

type Row = Record<string, unknown>;
type Result<T> =
	| { readonly ok: true; readonly data: T; readonly warnings?: readonly string[] }
	| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

const clock = { now: () => "2026-12-29T10:00:00.000Z" };

let writeSequence = 0;
function writeContext(projectRoot: string) {
	const sequence = ++writeSequence;
	return {
		projectRoot,
		sessionId: "stage3-review-fixes",
		toolCallId: `stage3-review-fixes-${sequence}`,
		digest: `stage3-review-fixes-digest-${sequence}`,
		assertActive() {},
		unchanged: () => true,
	};
}

function checked<T>(result: Result<T>): T {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return (result as { ok: true; data: T }).data;
}

function failed(result: Result<unknown>, pattern?: RegExp): { code: string; message: string } {
	assert.equal(result.ok, false, "expected a failure result");
	const error = (result as { ok: false; error: { code: string; message: string } }).error;
	if (pattern) assert.match(error.message, pattern);
	return error;
}

function warningsOf(result: Result<unknown>): readonly string[] {
	assert.equal(result.ok, true);
	return (result as { warnings?: readonly string[] }).warnings ?? [];
}

function engineRoot() {
	const root = mkdtempSync(join(tmpdir(), "stage3-review-fixes-"));
	seedProject(root);
	const statePath = join(root, "state", "state.json");
	const state = JSON.parse(readFileSync(statePath, "utf8")) as Row;
	const workflow = state.workflow as { nodes: Row[] };
	const node = workflow.nodes[0] as Row;
	node.status = "in_review";
	const keyInfo = node.keyInfo as Row;
	keyInfo.planState = "done";
	keyInfo.currentPlan = "01-01";
	writeFileSync(statePath, JSON.stringify(state, null, 2));
	const workDir = join(root, "phases", "01-energy", "work");
	mkdirSync(workDir, { recursive: true });
	writeFileSync(join(workDir, "result.txt"), "result");
	writeFileSync(join(workDir, "repeat.txt"), "repeat");
	return { root, statePath, workDir };
}

async function withEngineRoot(
	fn: (root: string, workDir: string) => Promise<void> | void,
	options: { readonly seedEvidence?: boolean } = {},
): Promise<void> {
	const { root, workDir } = engineRoot();
	try {
		if (options.seedEvidence === false) {
			rmSync(join(workDir, "result.txt"), { force: true });
			rmSync(join(workDir, "repeat.txt"), { force: true });
		}
		await withReadRoots([root], () => fn(root, workDir));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function recordReview(root: string, input: Row): Promise<void> {
	const payload = { projectRoot: root, phaseId: "01", kind: "computation", ...input };
	const previewResult = previewReviewRecord(payload as never, { clock });
	const preview = checked(previewResult);
	checked(
		await withWriteAccess(writeContext(root), () =>
			applyReviewRecord(
				{
					...payload,
					confirm: { previewDigest: preview.previewDigest, baseStateHash: preview.baseStateHash },
					actor: { kind: "user", source: "host" },
				} as never,
				{ clock },
			),
		),
	);
}

test("review-ext/record provenance reject fake independence and record provenanceVerified:false with warning", async () => {
	await withEngineRoot(async (root) => {
		const criteria = [
			{
				criterion_id: "C1",
				criterion: "compare",
				verdict: "pass",
				evidence: ["phases/01-energy/work/result.txt"],
			},
		];
		const contradiction = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: {
				phaseId: "01",
				criteria,
				provenance: {
					reviewerDispatchId: "run-1",
					reviewMode: "new",
					independenceClaimed: true,
					sameSource: true,
				},
			},
			clock,
		});
		failed(contradiction, /independenceClaimed|sameSource/i);
		assert.equal((contradiction as { error: { code: string } }).error.code, "INVALID_INPUT");

		for (const provenance of ["run-1", { reviewerDispatchId: 7 }, { bogus: true }]) {
			const badShape = previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: { phaseId: "01", criteria, provenance },
				clock,
			});
			assert.equal(failed(badShape).code, "INVALID_INPUT");
		}
		const conflict = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: {
				phaseId: "01",
				criteria,
				provenance: { reviewMode: "new" },
				reviewMode: "reuse",
			},
			clock,
		});
		failed(conflict, /conflicting provenance\.reviewMode/);

		const previewResult = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: {
				phaseId: "01",
				criteria,
				reviewerDispatchId: "run-forged-1",
				reviewMode: "new",
				independenceClaimed: true,
				sameSource: false,
			},
			clock,
		});
		const preview = checked(previewResult);
		const report = preview.data.report as Row;
		assert.equal(report.provenanceVerified, false);
		assert.deepEqual(report.provenance, {
			reviewerDispatchId: "run-forged-1",
			reviewMode: "new",
			independenceClaimed: true,
			sameSource: false,
		});
		assert.ok(warningsOf(previewResult).some((warning) => /provenance.*not verified/i.test(warning)));

		const recordBad = previewReviewRecord(
			{
				projectRoot: root,
				phaseId: "01",
				kind: "general",
				verdict: "pass",
				summary: "synthetic review",
				provenance: { reviewerDispatchId: "forged", independenceClaimed: true, sameSource: true },
			},
			{ clock },
		);
		assert.equal(failed(recordBad).code, "INVALID_INPUT");

		const recordInput = {
			projectRoot: root,
			phaseId: "01",
			kind: "general" as const,
			verdict: "pass" as const,
			summary: "synthetic review",
			provenance: {
				reviewerDispatchId: "forged-dispatch",
				reviewMode: "new",
				independenceClaimed: true,
				sameSource: false,
			},
		};
		const recordPreviewResult = previewReviewRecord(recordInput, { clock });
		const recordPreview = checked(recordPreviewResult);
		assert.equal(recordPreview.record.provenanceVerified, false);
		assert.ok(warningsOf(recordPreviewResult).some((warning) => /provenance.*not verified/i.test(warning)));
		const appliedResult = await withWriteAccess(writeContext(root), () =>
			applyReviewRecord(
				{
					...recordInput,
					confirm: {
						previewDigest: recordPreview.previewDigest,
						baseStateHash: recordPreview.baseStateHash,
					},
					actor: { kind: "user", source: "host" },
				},
				{ clock },
			),
		);
		const applied = checked(appliedResult);
		assert.equal(applied.record.provenanceVerified, false);
		assert.ok(warningsOf(appliedResult).some((warning) => /provenance.*not verified/i.test(warning)));
		const stored = JSON.parse(readFileSync(join(root, "phases", "01-energy", "REVIEW.json"), "utf8")) as Row;
		assert.equal(stored.provenanceVerified, false);
		assert.equal((stored.provenance as Row).reviewerDispatchId, "forged-dispatch");

		// A tampered record claiming contradiction or provenanceVerified:true is invalid on read.
		const tampered = {
			...stored,
			provenance: { reviewerDispatchId: "forged-dispatch", independenceClaimed: true, sameSource: true },
		};
		writeFileSync(join(root, "phases", "01-energy", "REVIEW.json"), `${JSON.stringify(tampered, null, 2)}\n`);
		const read = previewReview({ projectRoot: root, phaseId: "01" }, { clock });
		const readData = checked(read);
		assert.equal(readData.latestReviewRecord, null);
		assert.ok(readData.latestReview.validationErrors.length > 0);
	});
});

test("review-ext partial re-review re-verifies merged old criteria against current files", async () => {
	await withEngineRoot(async (root, workDir) => {
		const criteria = [
			{
				criterion_id: "C1",
				criterion: "compare",
				evidence: ["phases/01-energy/work/result.txt"],
			},
			{
				criterion_id: "C2",
				criterion: "repeat",
				evidence: ["phases/01-energy/work/repeat.txt"],
			},
		];
		const firstResult = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: { phaseId: "01", criteria },
			clock,
		});
		const first = checked(firstResult);
		const firstReport = first.data.report as Row;
		assert.equal(firstReport.verdict, "pass");
		assert.equal((firstReport.evidenceVerification as Row).allVerified, true);
		assert.deepEqual(firstReport.criteriaCounts, { pass: 2, fail: 0, uncovered: 0, waived: 0 });
		for (const item of firstReport.criteria as Row[]) {
			assert.equal(item.verdict, "pass");
			assert.equal(item.evidenceVerified, true);
			assert.equal(item.verdictSource, "derived");
		}
		checked(
			await withWriteAccess(writeContext(root), () =>
				applyReviewExt({
					projectRoot: root,
					action: "verify",
					payload: { phaseId: "01", criteria },
					confirm: { previewDigest: first.previewDigest, baseStateHash: first.baseStateHash },
					actor: { kind: "user", source: "host" },
					clock,
				}),
			),
		);

		const implicitAgainstExisting = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: { phaseId: "01", criteria: ["repeat revised"] },
			clock,
		});
		failed(implicitAgainstExisting, /implicit criteria/);

		rmSync(join(workDir, "result.txt"));
		const partialResult = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: {
				phaseId: "01",
				criteria: [
					{
						criterion_id: "C2",
						criterion: "repeat",
						verdict: "pass",
						evidence: ["phases/01-energy/work/repeat.txt"],
					},
				],
			},
			clock,
		});
		const partial = checked(partialResult);
		const report = partial.data.report as Row;
		const finalCriteria = report.criteria as Row[];
		assert.deepEqual(
			finalCriteria.map((item) => item.id),
			["C1", "C2"],
		);
		const c1 = finalCriteria.find((item) => item.id === "C1") as Row;
		assert.equal(c1.verdict, "uncovered");
		assert.equal(c1.evidenceVerified, false);
		assert.equal(((c1.evidenceChecks as Row[])[0] as Row).verified, false);
		assert.equal((report.evidenceVerification as Row).allVerified, false);
		assert.deepEqual(report.criteriaCounts, { pass: 1, fail: 0, uncovered: 1, waived: 0 });
		assert.equal(report.verdict, "inconclusive");
		assert.ok((report.uncovered as string[]).includes("compare"));
	});
});

test("review-ext default verdict never passes without verified evidence; explicit verdict stays advisory", async () => {
	await withEngineRoot(async (root) => {
		const urlResult = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: {
				phaseId: "01",
				criteria: [
					{
						criterion_id: "C1",
						criterion: "compare",
						evidence: ["https://example.invalid/paper"],
					},
				],
			},
			clock,
		});
		const urlReport = checked(urlResult).data.report as Row;
		assert.equal(urlReport.verdict, "inconclusive");
		assert.equal((urlReport.criteria as Row[])[0].verdict, "uncovered");
		assert.equal((urlReport.criteria as Row[])[0].evidenceVerified, false);
		assert.equal((urlReport.evidenceVerification as Row).allVerified, false);

		const missing = checked(
			previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: {
					phaseId: "01",
					criteria: [
						{
							criterion_id: "C1",
							criterion: "compare",
							evidence: ["phases/01-energy/work/missing.txt"],
						},
					],
				},
				clock,
			}),
		).data.report as Row;
		assert.equal(missing.verdict, "inconclusive");
		assert.equal((missing.criteria as Row[])[0].verdict, "uncovered");

		const globalUrl = checked(
			previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: {
					phaseId: "01",
					criteria: ["compare"],
					evidence: ["https://example.invalid/paper"],
				},
				clock,
			}),
		).data.report as Row;
		assert.equal(globalUrl.verdict, "inconclusive");
		assert.equal((globalUrl.criteria as Row[])[0].evidenceVerified, false);

		// Explicit verdict remains advisory: allowed even with unverified evidence, recorded as such.
		const explicit = checked(
			previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: {
					phaseId: "01",
					verdict: "pass",
					criteria: [
						{
							criterion_id: "C1",
							criterion: "compare",
							verdict: "pass",
							evidence: ["https://example.invalid/paper"],
						},
					],
				},
				clock,
			}),
		).data.report as Row;
		assert.equal(explicit.verdict, "pass");
		assert.equal((explicit.evidenceVerification as Row).allVerified, false);

		// Explicit verdict cannot uplift a defaulted/unverified criterion.
		const uplift = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: {
				phaseId: "01",
				verdict: "pass",
				criteria: [
					{
						criterion_id: "C1",
						criterion: "compare",
						evidence: ["https://example.invalid/paper"],
					},
				],
			},
			clock,
		});
		failed(uplift, /uplift/);
		assert.equal((uplift as { error: { code: string } }).error.code, "INVALID_INPUT");
	});
});

test("review-ext validates criterion ids/planCriteria, rejects mixing, and keeps old report compatibility", async () => {
	await withEngineRoot(async (root) => {
		const evidence = ["phases/01-energy/work/result.txt"];
		for (const badId of ["X1", "C", "C1a", "1"]) {
			const bad = previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: {
					phaseId: "01",
					criteria: [{ criterion_id: badId, criterion: "check", verdict: "pass", evidence }],
				},
				clock,
			});
			assert.equal(failed(bad).code, "INVALID_INPUT");
		}
		const duplicate = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: {
				phaseId: "01",
				criteria: [
					{ criterion_id: "C1", criterion: "a", verdict: "pass", evidence },
					{ criterion_id: "C1", criterion: "b", verdict: "pass", evidence },
				],
			},
			clock,
		});
		failed(duplicate, /duplicate criterion_id/);

		const mixed = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: {
				phaseId: "01",
				criteria: ["a", { criterion_id: "C1", criterion: "b", verdict: "pass", evidence }],
			},
			clock,
		});
		failed(mixed, /mix explicit criterion_id/);

		const implicit = checked(
			previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: { phaseId: "01", criteria: ["first", "second"], evidence },
				clock,
			}),
		).data.report as Row;
		assert.deepEqual(
			(implicit.criteria as Row[]).map((item) => item.id),
			["C1", "C2"],
		);

		const ordered = checked(
			previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: {
					phaseId: "01",
					criteria: [
						{ criterion_id: "C2", criterion: "b", verdict: "pass", evidence },
						{ criterion_id: "C1", criterion: "a", verdict: "pass", evidence },
					],
				},
				clock,
			}),
		).data.report as Row;
		assert.deepEqual(
			(ordered.criteria as Row[]).map((item) => item.id),
			["C2", "C1"],
		);

		const planBad = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: {
				phaseId: "01",
				criteria: [{ criterion_id: "C1", criterion: "a", verdict: "pass", evidence }],
				planCriteria: ["X1"],
			},
			clock,
		});
		failed(planBad, /planCriteria entries must match/);

		const planDuplicate = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: {
				phaseId: "01",
				criteria: [
					{ criterion_id: "C1", criterion: "a", verdict: "pass", evidence },
					{ criterion_id: "C2", criterion: "b", verdict: "pass", evidence },
				],
				planCriteria: ["C1", "C1"],
			},
			clock,
		});
		failed(planDuplicate, /duplicate planCriteria/);

		const planMismatch = previewReviewExt({
			projectRoot: root,
			action: "verify",
			payload: {
				phaseId: "01",
				criteria: [
					{ criterion_id: "C1", criterion: "a", verdict: "pass", evidence },
					{ criterion_id: "C2", criterion: "b", verdict: "pass", evidence },
				],
				planCriteria: ["C1"],
			},
			clock,
		});
		failed(planMismatch, /align with planCriteria/);

		const planOk = checked(
			previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: {
					phaseId: "01",
					criteria: [
						{ criterion_id: "C2", criterion: "b", verdict: "pass", evidence },
						{ criterion_id: "C1", criterion: "a", verdict: "pass", evidence },
					],
					planCriteria: ["C1", "C2"],
				},
				clock,
			}),
		).data.report as Row;
		assert.deepEqual(planOk.planCriteria, ["C1", "C2"]);
		assert.deepEqual(
			(planOk.criteria as Row[]).map((item) => item.id),
			["C2", "C1"],
		);

		// Legacy review-ext report without new fields/criteria verification metadata still loads and merges.
		const reviewsDir = join(root, "phases", "01-energy", "reviews");
		mkdirSync(reviewsDir, { recursive: true });
		const oldReport: Row = {
			schemaVersion: "pg-review-report-1",
			action: "verify",
			kind: "general",
			advisory: true,
			acceptance: false,
			phaseId: "01",
			reviewedStateHash: "sha256:legacy",
			contentHash: "sha256:legacy",
			findings: [],
			uncovered: [],
			waived: [],
			verdict: "pass",
			summary: "legacy verify report",
			criteria: [{ id: "C1", criterion: "compare", verdict: "pass", evidence }],
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		};
		const oldWithHash = { ...oldReport, reportHash: `sha256:${sha256Hex(canonicalJson(oldReport))}` };
		writeFileSync(join(reviewsDir, "verify.json"), formatJson(oldWithHash));
		const merged = checked(
			previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: {
					phaseId: "01",
					criteria: [
						{
							criterion_id: "C2",
							criterion: "repeat",
							verdict: "pass",
							evidence: ["phases/01-energy/work/repeat.txt"],
						},
					],
				},
				clock,
			}),
		).data.report as Row;
		assert.deepEqual(
			(merged.criteria as Row[]).map((item) => item.id),
			["C1", "C2"],
		);
		const legacyC1 = (merged.criteria as Row[]).find((item) => item.id === "C1") as Row;
		assert.equal(legacyC1.verdict, "pass");
		assert.equal(legacyC1.evidenceVerified, true);
		assert.equal((merged.evidenceVerification as Row).allVerified, true);
	});
});

test("review-ext waived requires a host user actor (owner and AI rejected); non-waived owner stays allowed", async () => {
	await withEngineRoot(async (root) => {
		const evidence = ["phases/01-energy/work/result.txt"];
		const waivedCriteria = [{ criterion_id: "C1", criterion: "compare", verdict: "waived", evidence }];
		const waivedPreview = checked(
			previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: { phaseId: "01", verdict: "pass_with_conditions", criteria: waivedCriteria },
				clock,
			}),
		);
		const ownerApply = await withWriteAccess(writeContext(root), () =>
			applyReviewExt({
				projectRoot: root,
				action: "verify",
				payload: { phaseId: "01", verdict: "pass_with_conditions", criteria: waivedCriteria },
				confirm: { previewDigest: waivedPreview.previewDigest, baseStateHash: waivedPreview.baseStateHash },
				actor: { kind: "owner", operation: "review.verify" },
				clock,
			}),
		);
		assert.equal(failed(ownerApply, /user actor/).code, "INVALID_INPUT");
		const aiApply = await withWriteAccess(writeContext(root), () =>
			applyReviewExt({
				projectRoot: root,
				action: "verify",
				payload: { phaseId: "01", verdict: "pass_with_conditions", criteria: waivedCriteria },
				confirm: { previewDigest: waivedPreview.previewDigest, baseStateHash: waivedPreview.baseStateHash },
				actor: { kind: "ai" },
				clock,
			}),
		);
		assert.equal(failed(aiApply).code, "INVALID_INPUT");

		const waivedListPayload = {
			phaseId: "01",
			verdict: "pass_with_conditions",
			criteria: [{ criterion_id: "C1", criterion: "compare", verdict: "pass", evidence }],
			waived: ["compare waived by user"],
		};
		const listPreview = checked(
			previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: waivedListPayload,
				clock,
			}),
		);
		const ownerListApply = await withWriteAccess(writeContext(root), () =>
			applyReviewExt({
				projectRoot: root,
				action: "verify",
				payload: waivedListPayload,
				confirm: { previewDigest: listPreview.previewDigest, baseStateHash: listPreview.baseStateHash },
				actor: { kind: "owner", operation: "review.verify" },
				clock,
			}),
		);
		assert.equal(failed(ownerListApply, /waived.*user actor/).code, "INVALID_INPUT");

		checked(
			await withWriteAccess(writeContext(root), () =>
				applyReviewExt({
					projectRoot: root,
					action: "verify",
					payload: waivedListPayload,
					confirm: { previewDigest: listPreview.previewDigest, baseStateHash: listPreview.baseStateHash },
					actor: { kind: "user", source: "host" },
					clock,
				}),
			),
		);
	});

	await withEngineRoot(async (root) => {
		const payload = {
			phaseId: "01",
			criteria: [
				{
					criterion_id: "C1",
					criterion: "compare",
					verdict: "pass",
					evidence: ["phases/01-energy/work/result.txt"],
				},
			],
		};
		const preview = checked(previewReviewExt({ projectRoot: root, action: "verify", payload, clock }));
		checked(
			await withWriteAccess(writeContext(root), () =>
				applyReviewExt({
					projectRoot: root,
					action: "verify",
					payload,
					confirm: { previewDigest: preview.previewDigest, baseStateHash: preview.baseStateHash },
					actor: { kind: "owner", operation: "review.verify" },
					clock,
				}),
			),
		);
	});
});

test("close inherits review negative outcome/limitations/unresolved and blocks full/positive upgrades", async () => {
	await withEngineRoot(async (root) => {
		await recordReview(root, {
			verdict: "pass",
			summary: "review claims pass text but negative outcome",
			outcome: "negative",
			limitations: ["coarse grid only"],
			unresolved: ["independent recalculation missing"],
		});
		const passClose = previewClose(
			{ projectRoot: root, phaseId: "01", summary: "close summary", verdict: "pass", workCompletion: "done" },
			{ clock },
		);
		failed(passClose, /cannot override|non-positive|cannot upgrade/i);
		assert.equal((passClose as { error: { code: string } }).error.code, "CONFLICT");

		const fullClose = previewClose(
			{
				projectRoot: root,
				phaseId: "01",
				summary: "close summary",
				verdict: "negative",
				workCompletion: "incomplete",
				acceptanceScope: "full",
				outcome: "negative",
			},
			{ clock },
		);
		failed(fullClose, /full acceptanceScope conflicts/);
		assert.equal((fullClose as { error: { code: string } }).error.code, "CONFLICT");

		const positiveOutcome = previewClose(
			{
				projectRoot: root,
				phaseId: "01",
				summary: "close summary",
				verdict: "negative",
				workCompletion: "incomplete",
				outcome: "positive",
			},
			{ clock },
		);
		failed(positiveOutcome, /positive outcome conflicts/);
		assert.equal((positiveOutcome as { error: { code: string } }).error.code, "CONFLICT");

		const inheritedInput = {
			projectRoot: root,
			phaseId: "01",
			summary: "negative close summary",
			verdict: "negative" as const,
			workCompletion: "incomplete" as const,
		};
		const inherited = checked(previewClose(inheritedInput, { clock }));
		assert.equal(inherited.verdict, "negative");
		assert.equal(inherited.acceptanceScope, "limited");
		assert.equal(inherited.outcome, "negative");
		assert.deepEqual(inherited.limitations, ["coarse grid only"]);
		assert.deepEqual(inherited.unresolved, ["independent recalculation missing"]);
		assert.match(inherited.summaryContent, /coarse grid only/);
		assert.match(inherited.summaryContent, /independent recalculation missing/);
		assert.match(inherited.summaryContent, /Acceptance scope: limited/);
		assert.match(inherited.summaryContent, /Outcome: negative/);

		const applied = checked(
			await withWriteAccess(writeContext(root), () =>
				applyClose(
					{
						...inheritedInput,
						confirm: { previewDigest: inherited.previewDigest, baseStateHash: inherited.baseStateHash },
						actor: { kind: "user", source: "host" },
					},
					{ clock },
				),
			),
		);
		assert.equal(applied.status, "accepted");
		assert.equal(applied.acceptanceScope, "limited");
		assert.equal(applied.outcome, "negative");
		assert.deepEqual(applied.limitations, ["coarse grid only"]);
		assert.deepEqual(applied.unresolved, ["independent recalculation missing"]);
		const closeRecord = JSON.parse(readFileSync(join(root, "phases", "01-energy", "CLOSE.json"), "utf8")) as Row;
		assert.equal(closeRecord.workCompletion, "incomplete");
		assert.equal(closeRecord.acceptanceScope, "limited");
		assert.equal(closeRecord.outcome, "negative");
		assert.deepEqual(closeRecord.limitations, ["coarse grid only"]);
		assert.deepEqual(closeRecord.unresolved, ["independent recalculation missing"]);
		const summaryText = readFileSync(join(root, "phases", "01-energy", "01-SUMMARY.md"), "utf8");
		assert.match(summaryText, /coarse grid only/);
		assert.match(summaryText, /independent recalculation missing/);
		assert.match(summaryText, /Outcome: negative/);
	});
});

test("close blocks pass_with_conditions or limitations-only reviews from upgrading to pass/full/positive", async () => {
	await withEngineRoot(async (root) => {
		await recordReview(root, {
			verdict: "pass_with_conditions",
			summary: "conditional review",
			outcome: "conditional",
			limitations: ["coarse grid only"],
		});
		const passClose = previewClose(
			{ projectRoot: root, phaseId: "01", summary: "close pass", verdict: "pass", workCompletion: "done" },
			{ clock },
		);
		failed(passClose, /cannot upgrade|pass cannot override/);
		assert.equal((passClose as { error: { code: string } }).error.code, "CONFLICT");

		const fullClose = previewClose(
			{
				projectRoot: root,
				phaseId: "01",
				summary: "conditional close",
				verdict: "pass_with_conditions",
				acceptanceScope: "full",
				workCompletion: "done",
			},
			{ clock },
		);
		failed(fullClose, /full acceptanceScope conflicts/);

		const positiveOutcome = previewClose(
			{
				projectRoot: root,
				phaseId: "01",
				summary: "conditional close",
				verdict: "pass_with_conditions",
				outcome: "positive",
				workCompletion: "done",
			},
			{ clock },
		);
		failed(positiveOutcome, /positive outcome conflicts/);

		const conditional = checked(
			previewClose(
				{
					projectRoot: root,
					phaseId: "01",
					summary: "conditional close",
					verdict: "pass_with_conditions",
					workCompletion: "done",
				},
				{ clock },
			),
		);
		assert.equal(conditional.acceptanceScope, "limited");
		assert.equal(conditional.outcome, "conditional");
		assert.deepEqual(conditional.limitations, ["coarse grid only"]);
		assert.match(conditional.summaryContent, /coarse grid only/);
		assert.match(conditional.summaryContent, /Acceptance scope: limited/);
	});
});

test("close rejects pass/upgrades when a pass-verdict review record carries limitations only", async () => {
	await withEngineRoot(async (root) => {
		await recordReview(root, {
			verdict: "pass",
			summary: "pass review with limitations",
			limitations: ["review limitation: coarse grid"],
		});
		const passClose = previewClose(
			{ projectRoot: root, phaseId: "01", summary: "close pass", verdict: "pass", workCompletion: "done" },
			{ clock },
		);
		failed(passClose, /pass cannot override|conditional\/limited/);
		assert.equal((passClose as { error: { code: string } }).error.code, "CONFLICT");
		failed(
			previewClose(
				{
					projectRoot: root,
					phaseId: "01",
					summary: "close full",
					verdict: "pass_with_conditions",
					workCompletion: "done",
					acceptanceScope: "full",
				},
				{ clock },
			),
			/full acceptanceScope conflicts/,
		);
		const conditional = checked(
			previewClose(
				{
					projectRoot: root,
					phaseId: "01",
					summary: "conditional close",
					verdict: "pass_with_conditions",
					workCompletion: "done",
				},
				{ clock },
			),
		);
		assert.equal(conditional.acceptanceScope, "limited");
		assert.equal(conditional.outcome, "conditional");
		assert.deepEqual(conditional.limitations, ["review limitation: coarse grid"]);
		assert.match(conditional.summaryContent, /review limitation: coarse grid/);
		assert.match(conditional.summaryContent, /Acceptance scope: limited/);
	});
});

test("close limitations/unresolved default to limited scope and non-positive outcome; pass untouched stays full/positive", async () => {
	await withEngineRoot(async (root) => {
		await recordReview(root, { verdict: "pass", summary: "clean review" });
		const passBase = { projectRoot: root, phaseId: "01", verdict: "pass" as const, workCompletion: "done" as const };

		const unresolvedClose = checked(
			previewClose({ ...passBase, summary: "close with unresolved", unresolved: ["open check"] }, { clock }),
		);
		assert.equal(unresolvedClose.acceptanceScope, "limited");
		assert.equal(unresolvedClose.outcome, "limited");
		assert.notEqual(unresolvedClose.outcome, "positive");
		assert.match(unresolvedClose.summaryContent, /open check/);
		failed(
			previewClose(
				{
					...passBase,
					summary: "close with unresolved full",
					unresolved: ["open check"],
					acceptanceScope: "full",
				},
				{ clock },
			),
			/full acceptanceScope conflicts/,
		);
		failed(
			previewClose(
				{
					...passBase,
					summary: "close with unresolved positive",
					unresolved: ["open check"],
					outcome: "positive",
				},
				{ clock },
			),
			/positive outcome conflicts/,
		);

		const limitationsClose = checked(
			previewClose({ ...passBase, summary: "close with limitations", limitations: ["coarse grid only"] }, { clock }),
		);
		assert.equal(limitationsClose.acceptanceScope, "limited");
		assert.equal(limitationsClose.outcome, "limited");
		failed(
			previewClose(
				{
					...passBase,
					summary: "close with limitations full",
					limitations: ["coarse grid only"],
					acceptanceScope: "full",
				},
				{ clock },
			),
			/full acceptanceScope conflicts/,
		);
		failed(
			previewClose(
				{
					...passBase,
					summary: "close with limitations positive",
					limitations: ["coarse grid only"],
					outcome: "positive",
				},
				{ clock },
			),
			/positive outcome conflicts/,
		);

		const incompleteClose = checked(
			previewClose({ ...passBase, summary: "incomplete work", workCompletion: "incomplete" }, { clock }),
		);
		assert.equal(incompleteClose.closeRecord.workCompletion, "incomplete");
		assert.equal(incompleteClose.acceptanceScope, "limited");
		assert.equal(incompleteClose.outcome, "limited");
		failed(
			previewClose(
				{
					...passBase,
					summary: "incomplete work positive",
					workCompletion: "incomplete",
					outcome: "positive",
				},
				{ clock },
			),
			/positive outcome conflicts/,
		);

		const clean = checked(previewClose({ ...passBase, summary: "clean close" }, { clock }));
		assert.equal(clean.acceptanceScope, "full");
		assert.equal(clean.outcome, "positive");
		const explicitFull = checked(
			previewClose(
				{
					...passBase,
					summary: "explicit full close",
					acceptanceScope: "full",
					outcome: "positive",
				},
				{ clock },
			),
		);
		assert.equal(explicitFull.acceptanceScope, "full");
		assert.equal(explicitFull.outcome, "positive");
	});
});

test("review record persists new fields and rejects invalid criteria/planCriteria/provenance; legacy record compatible", async () => {
	await withEngineRoot(async (root) => {
		const input = {
			projectRoot: root,
			phaseId: "01",
			kind: "general" as const,
			verdict: "pass_with_conditions" as const,
			summary: "synthetic review record",
			outcome: "conditional",
			limitations: ["coarse grid only"],
			unresolved: ["recheck pending"],
			criteria: [
				{
					criterion_id: "C1",
					criterion: "compare",
					verdict: "pass",
					evidence: ["phases/01-energy/work/result.txt"],
				},
			],
			planCriteria: ["C1"],
			provenance: {
				reviewerDispatchId: "run-rec-1",
				reviewMode: "new",
				independenceClaimed: false,
				sameSource: true,
			},
			staleReasons: ["prior content changed"],
		};
		const previewResult = previewReviewRecord(input, { clock });
		const preview = checked(previewResult);
		assert.ok(warningsOf(previewResult).some((warning) => /provenance.*not verified/i.test(warning)));
		assert.equal(preview.record.provenanceVerified, false);
		assert.equal(preview.record.outcome, "conditional");
		assert.deepEqual(preview.record.limitations, ["coarse grid only"]);
		assert.deepEqual(preview.record.unresolved, ["recheck pending"]);
		assert.deepEqual(preview.record.planCriteria, ["C1"]);
		assert.deepEqual(preview.record.staleReasons, ["prior content changed"]);
		const appliedResult = await withWriteAccess(writeContext(root), () =>
			applyReviewRecord(
				{
					...input,
					confirm: { previewDigest: preview.previewDigest, baseStateHash: preview.baseStateHash },
					actor: { kind: "user", source: "host" },
				},
				{ clock },
			),
		);
		checked(appliedResult);
		const stored = JSON.parse(readFileSync(join(root, "phases", "01-energy", "REVIEW.json"), "utf8")) as Row;
		assert.equal(stored.schemaVersion, REVIEW_RECORD_SCHEMA_VERSION);
		assert.equal(stored.outcome, "conditional");
		assert.deepEqual(stored.limitations, ["coarse grid only"]);
		assert.deepEqual(stored.unresolved, ["recheck pending"]);
		assert.deepEqual(stored.planCriteria, ["C1"]);
		assert.equal(stored.provenanceVerified, false);

		const badOutcome = previewReviewRecord({ ...input, outcome: "two words" }, { clock });
		assert.equal(failed(badOutcome).code, "INVALID_INPUT");
		const badCriteria = previewReviewRecord(
			{ ...input, criteria: [{ criterion_id: "X1", criterion: "compare" }], planCriteria: undefined },
			{ clock },
		);
		assert.equal(failed(badCriteria).code, "INVALID_INPUT");
		const duplicateCriteria = previewReviewRecord(
			{
				...input,
				criteria: [
					{ criterion_id: "C1", criterion: "a" },
					{ criterion_id: "C1", criterion: "b" },
				],
				planCriteria: undefined,
			},
			{ clock },
		);
		assert.equal(failed(duplicateCriteria).code, "INVALID_INPUT");
		const mismatchPlan = previewReviewRecord({ ...input, planCriteria: ["C2"] }, { clock });
		assert.equal(failed(mismatchPlan).code, "INVALID_INPUT");
		const badStale = previewReviewRecord({ ...input, staleReasons: [""] }, { clock });
		assert.equal(failed(badStale).code, "INVALID_INPUT");

		// Legacy REVIEW.json without new fields remains readable and valid.
		const legacyPath = join(root, "phases", "01-energy", "REVIEW.json");
		const legacy = {
			schemaVersion: REVIEW_RECORD_SCHEMA_VERSION,
			phaseId: "01",
			kind: "general",
			verdict: "pass",
			advisory: true,
			acceptance: false,
			summary: "legacy review",
			findings: [],
			uncovered: [],
			reviewedStateHash: "sha256:legacy",
			contentHash: "sha256:legacy",
			refs: [],
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		};
		writeFileSync(legacyPath, `${JSON.stringify(legacy, null, 2)}\n`);
		const legacyRead = checked(previewReview({ projectRoot: root, phaseId: "01" }, { clock }));
		assert.ok(legacyRead.latestReviewRecord);
		assert.equal(legacyRead.latestReviewRecord?.provenanceVerified, undefined);
		assert.equal(legacyRead.latestReview.validationErrors.length, 0);
	});
});
