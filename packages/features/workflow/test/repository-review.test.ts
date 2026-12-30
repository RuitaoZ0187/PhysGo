import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { withReadRoots } from "../src/engine/files.ts";
import { normalizeContentReviews, projectContentReviews } from "../src/host/repository-review.ts";
import { contentReviewInputsHash } from "../src/host/repository-scope.ts";
import { buildSnapshot } from "../src/host/repository-snapshot.ts";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "physgo-review-")),
		base = join(root, "PhysGo"),
		phaseDir = join(base, "phases", "01-test");
	mkdirSync(phaseDir, { recursive: true });
	const meta = { schema_version: 1, primary_type: "computation", subtypes: [], phase_id: "p-synthetic" };
	const planText =
		"# Phase 01\n> primary_type: computation\n## Plans\n### 01-01 Mesh\n**大目标**：mesh\n**小目标（验证点）**：refine\n**工作路径**：work/\n**方法指引**：test\n**完成标准**：\n- C1: compare\n\n";
	for (const [name, text] of Object.entries({
		"PROJECT.md": "- mode: standard\n",
		"ROADMAP.md": "map",
		"state.json": "{}",
		"STATE.md": "state",
		"CONTEXT.md": "ctx",
	}))
		writeFileSync(join(base, name), text);
	writeFileSync(join(phaseDir, ".physgo-phase.json"), JSON.stringify(meta));
	writeFileSync(join(phaseDir, "01-PLAN.md"), planText);
	return { root, base, phaseDir, meta, planText, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
test("normalizes content review request and rejects invalid records", () => {
	assert.deepEqual(normalizeContentReviews(undefined, "01"), []);
	assert.deepEqual(
		normalizeContentReviews(
			[{ phase: "1", plan: "1-1", status: "pass", reviewer: "reviewer", inputsHash: "abc" }],
			"01",
		),
		[{ phase: "01", plan: "01-01", status: "pass", reviewer: "reviewer", inputsHash: "abc" }],
	);
	assert.throws(() => normalizeContentReviews([{ plan: "02-01", status: "pass", reviewer: "r" }], "01"));
	assert.throws(() => normalizeContentReviews([{ plan: "01-01", status: "bogus", reviewer: "r" }], "01"));
	assert.throws(() =>
		normalizeContentReviews([{ plan: "01-01", status: "pass", reviewer: "r", exemptions: [] }], "01"),
	);
});
test("projects a hashed lightweight attestation and increments revision without closing", () => {
	const f = fixture();
	try {
		withReadRoots([f.root], () => {
			const state: Record<string, unknown> = {
				plans: { "01-01": { status: "in_progress" } },
				session: { revision: 3, dirty: true },
			};
			const hash = contentReviewInputsHash(f.base, "01", "01-01", { status: state });
			const reviews = normalizeContentReviews(
				[{ plan: "01-01", status: "pass", reviewer: "r", inputsHash: hash }],
				"01",
			);
			projectContentReviews(state, reviews, {
				phase: "01",
				timestamp: "2026-01-01T12:00:00+00:00",
				phaseDir: f.phaseDir,
				planText: f.planText,
				meta: f.meta,
			});
			assert.deepEqual(state, {
				plans: {
					"01-01": {
						status: "in_progress",
						content_review: {
							status: "pass",
							reviewed_at: "2026-01-01T12:00:00+00:00",
							reviewer: "r",
							inputs_hash: hash,
						},
					},
				},
				session: { revision: 4, dirty: true },
			});
		});
	} finally {
		f.cleanup();
	}
});
test("rejects stale hash or unsupported close snapshot without mutating", () => {
	const f = fixture();
	try {
		withReadRoots([f.root], () => {
			const state: Record<string, unknown> = { plans: {}, session: { revision: 0 } };
			const options = {
				phase: "01",
				timestamp: "2026-01-01T12:00:00+00:00",
				phaseDir: f.phaseDir,
				planText: f.planText,
				meta: f.meta,
			};
			const stale = normalizeContentReviews(
				[{ plan: "01-01", status: "pass", reviewer: "r", inputsHash: "stale" }],
				"01",
			);
			assert.throws(() => projectContentReviews(state, stale, options));
			const close = normalizeContentReviews(
				[{ plan: "01-01", status: "pass", reviewer: "r", summaryTitle: "s", summaryMd: "text", scope: ["a"] }],
				"01",
			);
			assert.throws(() => projectContentReviews(state, close, options));
			assert.deepEqual(state, { plans: {}, session: { revision: 0 } });
		});
	} finally {
		f.cleanup();
	}
});

test("overlay changes inputs hash without writing project files", () => {
	const f = fixture();
	try {
		withReadRoots([f.root], () => {
			const state: Record<string, unknown> = { plans: {}, session: { revision: 0 } };
			const overlay = new Map([["CONTEXT.md", "preview"]]);
			const before = contentReviewInputsHash(f.base, "01", "01-01", { status: state });
			const after = contentReviewInputsHash(f.base, "01", "01-01", { status: state, overlay });
			assert.notEqual(before, after);
			const review = normalizeContentReviews(
				[{ plan: "01-01", status: "pass", reviewer: "r", inputsHash: after }],
				"01",
			);
			projectContentReviews(state, review, {
				phase: "01",
				timestamp: "2026-01-01T12:00:00+00:00",
				phaseDir: f.phaseDir,
				planText: f.planText,
				meta: f.meta,
				overlay,
			});
			assert.equal(
				(
					((state.plans as Record<string, unknown>)["01-01"] as Record<string, unknown>).content_review as Record<
						string,
						unknown
					>
				).inputs_hash,
				after,
			);
			assert.equal(readFileSync(join(f.base, "CONTEXT.md"), "utf8"), "ctx");
		});
	} finally {
		f.cleanup();
	}
});

test("projects validated frozen snapshot and rejects changed close text", () => {
	const f = fixture();
	try {
		withReadRoots([f.root], () => {
			const state: Record<string, unknown> = {
				schema_version: 1,
				plans: {},
				session: { revision: 0, dirty: false, last_saved_revision: 0 },
				phase_acceptance: { accepted_by_user: false, accepted_at: null },
			};
			writeFileSync(join(f.phaseDir, ".physgo-status.json"), JSON.stringify(state));
			const payload = { summary_title: "Summary", summary_md: "Evidence reviewed.", entry: "Done" };
			const snapshot = buildSnapshot(f.base, "01", "01-01", payload, [], "2026-01-01T12:00:00+00:00");
			const manifest: Record<string, unknown> = { ...snapshot.manifest, status: "active" };
			const id = manifest.snapshot_id as string;
			const options = {
				phase: "01",
				timestamp: "2026-01-01T12:00:00+00:00",
				phaseDir: f.phaseDir,
				planText: f.planText,
				meta: f.meta,
				previewSnapshot: manifest,
			};
			const bad = normalizeContentReviews(
				[
					{
						plan: "01-01",
						status: "pass",
						reviewer: "r",
						snapshotId: id,
						summaryTitle: "Summary",
						summaryMd: "Changed",
						entry: "Done",
					},
				],
				"01",
			);
			assert.throws(() => projectContentReviews(state, bad, options));
			assert.equal((state.session as Record<string, unknown>).revision, 0);
			const good = normalizeContentReviews(
				[
					{
						plan: "01-01",
						status: "pass",
						reviewer: "r",
						snapshotId: id,
						summaryTitle: "Summary",
						summaryMd: "Evidence reviewed.",
						entry: "Done",
					},
				],
				"01",
			);
			projectContentReviews(state, good, options);
			const plan = (state.plans as Record<string, Record<string, unknown>>)["01-01"];
			const review = plan.content_review as Record<string, unknown>;
			const close = review.close_payload as Record<string, unknown>;
			assert.equal(close.snapshot_id, id);
			assert.equal(close.snapshot_sha256, manifest.snapshot_sha256);
			assert.equal((state.session as Record<string, unknown>).revision, 1);
			assert.equal(plan.acceptance, undefined);
		});
	} finally {
		f.cleanup();
	}
});

test("disk snapshot, included scope and stale bytes are checked without mutation", () => {
	const f = fixture();
	try {
		withReadRoots([f.root], () => {
			const state: Record<string, unknown> = {
				schema_version: 1,
				plans: {},
				session: { revision: 0, dirty: false, last_saved_revision: 0 },
				phase_acceptance: { accepted_by_user: false, accepted_at: null },
			};
			writeFileSync(join(f.phaseDir, ".physgo-status.json"), JSON.stringify(state));
			mkdirSync(join(f.root, "work"));
			writeFileSync(join(f.root, "work", "extra.txt"), "reviewed");
			const payload = { summary_title: "Summary", summary_md: "Evidence reviewed.", entry: "Done" };
			const snap = buildSnapshot(f.base, "01", "01-01", payload, ["work/extra.txt"], "2026-01-01T12:00:00+00:00");
			const id = snap.manifest.snapshot_id as string;
			const dir = join(f.base, ".physgo-review-snapshots", id);
			for (const [rel, bytes] of snap.files) {
				const path = join(dir, rel);
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, bytes);
			}
			const opts = {
				phase: "01",
				timestamp: "2026-01-01T12:00:00+00:00",
				phaseDir: f.phaseDir,
				planText: f.planText,
				meta: f.meta,
			};
			const review = normalizeContentReviews(
				[
					{
						plan: "01-01",
						status: "pass",
						reviewer: "r",
						snapshotId: id,
						summaryTitle: "Summary",
						summaryMd: "Evidence reviewed.",
						entry: "Done",
					},
				],
				"01",
			);
			const wrongScope = normalizeContentReviews(
				[
					{
						plan: "01-01",
						status: "pass",
						reviewer: "r",
						snapshotId: id,
						summaryTitle: "Summary",
						summaryMd: "Evidence reviewed.",
						entry: "Done",
						scope: ["work/extra.txt"],
					},
				],
				"01",
			);
			assert.throws(() => projectContentReviews(state, wrongScope, opts));
			const falseSnapshot = { ...snap.manifest, status: "superseded" };
			assert.throws(() => projectContentReviews(state, review, { ...opts, previewSnapshot: falseSnapshot }));
			writeFileSync(join(f.root, "work", "extra.txt"), "changed");
			assert.throws(() => projectContentReviews(state, review, opts));
			assert.equal((state.session as Record<string, unknown>).revision, 0);
			writeFileSync(join(f.root, "work", "extra.txt"), "reviewed");
			projectContentReviews(state, review, opts);
			const plan = (state.plans as Record<string, Record<string, unknown>>)["01-01"];
			const close = (plan.content_review as Record<string, unknown>).close_payload as Record<string, unknown>;
			assert.ok((close.scope as string[]).includes("work/extra.txt"));
			assert.deepEqual(Object.keys(close.close_text_sha256 as object), [
				"summary_title",
				"summary_md",
				"entry",
				"combined",
			]);
		});
	} finally {
		f.cleanup();
	}
});

test("lightweight review follows oracle when snapshot ID is supplied without summary", () => {
	const f = fixture();
	try {
		withReadRoots([f.root], () => {
			const state: Record<string, unknown> = { plans: {}, session: { revision: 0 } };
			const review = normalizeContentReviews(
				[{ plan: "01-01", status: "pass", reviewer: "r", snapshotId: "rs-1234567890abcdef" }],
				"01",
			);
			projectContentReviews(state, review, {
				phase: "01",
				timestamp: "2026-01-01T12:00:00+00:00",
				phaseDir: f.phaseDir,
				planText: f.planText,
				meta: f.meta,
			});
			const item = (state.plans as Record<string, Record<string, unknown>>)["01-01"].content_review as Record<
				string,
				unknown
			>;
			assert.equal(item.close_payload, undefined);
		});
	} finally {
		f.cleanup();
	}
});
