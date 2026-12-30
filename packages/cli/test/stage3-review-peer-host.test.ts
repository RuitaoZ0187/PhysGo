import assert from "node:assert/strict";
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
import type { ToolResult } from "@physgo/contracts";
import type { WebConnectorPort } from "../../features/workflow/src/engine/contracts/connectors.ts";
import type { WorkflowResult } from "../../features/workflow/src/engine/contracts/ports.ts";
import { withReadRoots, withWriteAccess } from "../../features/workflow/src/engine/files.ts";
import { failResult, okRead } from "../../features/workflow/src/engine/result.ts";
import {
	applyReviewExt,
	PEER_SEAT_PRESETS,
	PEER_SEATS,
	previewReviewExt,
} from "../../features/workflow/src/engine/review-ext/index.ts";
import { canonicalJson, formatJson, sha256Hex } from "../../features/workflow/src/engine/storage/index.ts";
import { validateApplyToolInput } from "../../features/workflow/src/host/contract.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHost } from "../src/host.ts";

type Row = Record<string, unknown>;

const CLOCK_NOW = "2026-12-29T10:00:00.000Z";

const clock = { now: () => CLOCK_NOW };

let writeSequence = 0;

function writeContext(root: string) {
	const sequence = ++writeSequence;
	return {
		projectRoot: root,
		sessionId: "stage3-review-peer-host",
		toolCallId: `stage3-review-peer-host-${sequence}`,
		digest: `stage3-review-peer-host-digest-${sequence}`,
		assertActive() {},
		unchanged: () => true,
	};
}

function checked<T>(result: WorkflowResult<T>): T {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return (result as { ok: true; data: T }).data;
}

function failed(result: WorkflowResult<unknown>, pattern?: RegExp): { code: string; message: string } {
	assert.equal(result.ok, false, "expected a failure result");
	const error = (result as { ok: false; error: { code: string; message: string } }).error;
	if (pattern) assert.match(error.message, pattern);
	return error;
}

function snapshot(root: string) {
	const entries: [string, number | bigint, bigint, string | null][] = [];
	const walk = (dir: string): void => {
		for (const name of readdirSync(dir).sort()) {
			const path = join(dir, name);
			const stat = lstatSync(path, { bigint: true });
			assert.ok(stat.isDirectory() || stat.isFile() || stat.isSymbolicLink(), path);
			const digest = stat.isFile()
				? `sha256:${sha256Hex(readFileSync(path))}`
				: stat.isSymbolicLink()
					? "symlink"
					: null;
			entries.push([relative(root, path), stat.mode, stat.mtimeNs, digest]);
			if (stat.isDirectory()) walk(path);
		}
	};
	walk(root);
	return entries.sort(([a], [b]) => a.localeCompare(b));
}

function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "stage3-review-peer-host-"));
	seedProject(root);
	const statePath = join(root, "state", "state.json");
	const state = JSON.parse(readFileSync(statePath, "utf8")) as Row;
	const workflow = state.workflow as { nodes: Row[] };
	(workflow.nodes[0] as Row).status = "in_review";
	writeFileSync(statePath, JSON.stringify(state, null, 2));
	mkdirSync(join(root, "phases", "01-energy", "work"), { recursive: true });
	writeFileSync(join(root, "phases", "01-energy", "work", "result.txt"), "result");
	return root;
}

function statePathFor(root: string): string {
	return join(root, "state", "state.json");
}

function reportsDir(root: string): string {
	return join(root, "phases", "01-energy", "reviews");
}

function reportPathFor(root: string, file: string): string {
	return join(reportsDir(root), file);
}

function nodeStatus(root: string): string {
	const state = JSON.parse(readFileSync(statePathFor(root), "utf8")) as Row;
	return ((state.workflow as Row).nodes as Row[])[0]!.status as string;
}

async function withRoot<T>(root: string, fn: () => Promise<T> | T): Promise<T> {
	return await withReadRoots([root], fn);
}

async function applyWithRoot<T>(root: string, fn: () => Promise<T> | T): Promise<T> {
	return await withReadRoots([root], () => withWriteAccess(writeContext(root), fn));
}

function assignmentsFor(seats: readonly string[]): Row[] {
	return seats.map((seat, index) => ({
		reviewerId: `reviewer-${index + 1}`,
		seat,
		role: seat,
	}));
}

class MockWebPort implements WebConnectorPort {
	readonly kind = "web" as const;

	disabled = false;

	readonly calls: { method: string; input: Row }[] = [];

	readonly failIdentifiers = new Set<string>();

	readonly failQueries = new Set<string>();

	readonly failUrls = new Set<string>();

	async search(input: { readonly query: string; readonly limit?: number; readonly source?: string }): Promise<
		WorkflowResult<{
			readonly hits: readonly {
				readonly title: string;
				readonly authors: readonly string[];
				readonly year?: number;
				readonly venue?: string;
				readonly doi?: string;
				readonly arxiv?: string;
				readonly url?: string;
				readonly abstract?: string;
				readonly source: string;
				readonly fetchedAt: string;
			}[];
			readonly fetchedAt: string;
		}>
	> {
		this.calls.push({ method: "search", input: { ...input } });
		if (this.failQueries.has(input.query)) {
			return failResult({ code: "IO_FAILED", message: "mock search offline" });
		}
		return okRead({
			hits: [
				{
					title: "Public synthetic hit",
					authors: ["A. Author"],
					year: 2020,
					url: "https://example.org/hit",
					source: "mock",
					fetchedAt: CLOCK_NOW,
				},
			],
			fetchedAt: CLOCK_NOW,
		});
	}

	async verifyIdentifier(input: { readonly identifier: string; readonly kind?: "doi" | "arxiv" | "url" }): Promise<
		WorkflowResult<{
			readonly identifier: string;
			readonly identifierKind: "doi" | "arxiv" | "url";
			readonly found: boolean;
			readonly title?: string;
			readonly authors?: readonly string[];
			readonly year?: number;
			readonly version?: string;
			readonly retracted?: boolean;
			readonly retractionNote?: string;
			readonly fetchedAt: string;
			readonly source: string;
		}>
	> {
		this.calls.push({ method: "verifyIdentifier", input: { ...input } });
		if (this.failIdentifiers.has(input.identifier)) {
			return failResult({ code: "IO_FAILED", message: "mock offline verification" });
		}
		return okRead({
			identifier: input.identifier,
			identifierKind: input.kind ?? "doi",
			found: true,
			title: "Public synthetic paper",
			authors: ["A. Author"],
			year: 2020,
			fetchedAt: CLOCK_NOW,
			source: "mock",
		});
	}

	async fetchUrl(input: {
		readonly url: string;
	}): Promise<WorkflowResult<{ readonly url: string; readonly content: string; readonly fetchedAt: string }>> {
		this.calls.push({ method: "fetchUrl", input: { ...input } });
		if (this.failUrls.has(input.url)) {
			return failResult({ code: "IO_FAILED", message: "mock fetch offline" });
		}
		return okRead({ url: input.url, content: "public synthetic page", fetchedAt: CLOCK_NOW });
	}
}

function stringLeaves(value: unknown, out: string[] = []): string[] {
	if (typeof value === "string") out.push(value);
	else if (Array.isArray(value)) for (const item of value) stringLeaves(item, out);
	else if (typeof value === "object" && value !== null)
		for (const item of Object.values(value)) stringLeaves(item, out);
	return out;
}

test("peer seat presets, quorum and legacy modes stay advisory-only and reject mismatches with zero writes", async (t) => {
	assert.deepEqual(PEER_SEATS, { single: 1, three: 3, five: 5 });
	assert.equal(PEER_SEAT_PRESETS.three, 3);
	assert.equal(PEER_SEAT_PRESETS.five, 5);

	const roots: string[] = [];
	const tempRoot = (): string => {
		const root = makeRoot();
		roots.push(root);
		return root;
	};
	t.after(() => {
		for (const root of roots) rmSync(root, { recursive: true, force: true });
	});

	const rootThree = tempRoot();
	await withRoot(rootThree, async () => {
		const assignments = assignmentsFor(["reader", "literature", "physics"]);
		const payload: Row = {
			phaseId: "01",
			mode: "panel",
			seatPreset: "three",
			assignments,
			summary: "Three-seat synthetic peer report (advisory).",
		};
		const preview = checked(previewReviewExt({ projectRoot: rootThree, action: "peer", payload, clock }));
		const report = preview.data.report as Row;
		assert.equal(report.mode, "panel");
		assert.equal(report.seatPreset, "three");
		assert.equal(report.seats, 3);
		assert.equal(report.quorum, 3);
		assert.equal(report.advisory, true);
		assert.equal(report.acceptance, false);
		assert.equal(report.dispatched, false);
		assert.equal(report.autoAccepted, false);
		assert.equal(preview.changed, true);
		assert.deepEqual(
			(report.assignments as Row[]).map((item) => [item.reviewerId, item.seat, item.role, item.status]),
			[
				["reviewer-1", "reader", "reader", "assigned_advisory"],
				["reviewer-2", "literature", "literature", "assigned_advisory"],
				["reviewer-3", "physics", "physics", "assigned_advisory"],
			],
		);
		assert.equal(existsSync(reportsDir(rootThree)), false, "preview must not write reports");

		const stateBefore = readFileSync(statePathFor(rootThree), "utf8");
		const applied = checked(
			await applyWithRoot(rootThree, () =>
				applyReviewExt({
					projectRoot: rootThree,
					action: "peer",
					payload,
					confirm: { previewDigest: preview.previewDigest, baseStateHash: preview.baseStateHash },
					actor: { kind: "user", source: "host" },
					clock,
				}),
			),
		) as Row;
		assert.equal(applied.advisory, true);
		assert.equal(applied.acceptance, false);
		const stored = JSON.parse(readFileSync(reportPathFor(rootThree, "peer-panel.json"), "utf8")) as Row;
		assert.equal(stored.advisory, true);
		assert.equal(stored.acceptance, false);
		assert.equal(stored.dispatched, false);
		assert.equal(stored.autoAccepted, false);
		assert.equal(stored.seatPreset, "three");
		assert.equal(stored.seats, 3);
		assert.equal(stored.quorum, 3);
		assert.equal((stored.assignments as Row[]).length, 3);
		assert.equal(existsSync(join(rootThree, "phases", "01-energy", "CLOSE.json")), false);
		assert.equal(existsSync(join(rootThree, "phases", "01-energy", "REVIEW.json")), false);
		assert.equal(readFileSync(statePathFor(rootThree), "utf8"), stateBefore, "review must not change state.json");
		assert.equal(nodeStatus(rootThree), "in_review", "review must not auto-advance phase status");
	});

	const rootFive = tempRoot();
	await withRoot(rootFive, async () => {
		const fiveAssignments = assignmentsFor(["reader", "literature", "math", "physics", "significance"]);
		const payload: Row = {
			phaseId: "01",
			mode: "panel",
			seatPreset: "five",
			assignments: fiveAssignments,
			quorum: 5,
			summary: "Five-seat synthetic peer report (advisory).",
		};
		const preview = checked(previewReviewExt({ projectRoot: rootFive, action: "peer", payload, clock }));
		const report = preview.data.report as Row;
		assert.equal(report.seatPreset, "five");
		assert.equal(report.seats, 5);
		assert.equal(report.quorum, 5);
		assert.equal((report.assignments as Row[]).length, 5);
		assert.equal(report.advisory, true);
		assert.equal(report.acceptance, false);
		assert.equal(report.dispatched, false);
		checked(
			await applyWithRoot(rootFive, () =>
				applyReviewExt({
					projectRoot: rootFive,
					action: "peer",
					payload,
					confirm: { previewDigest: preview.previewDigest, baseStateHash: preview.baseStateHash },
					actor: { kind: "user", source: "host" },
					clock,
				}),
			),
		);
		const stored = JSON.parse(readFileSync(reportPathFor(rootFive, "peer-panel.json"), "utf8")) as Row;
		assert.equal(stored.seatPreset, "five");
		assert.equal(stored.seats, 5);
		assert.equal(stored.quorum, 5);
		assert.equal(stored.advisory, true);
		assert.equal(stored.acceptance, false);
		assert.equal(nodeStatus(rootFive), "in_review");
	});

	const rootLegacy = tempRoot();
	await withRoot(rootLegacy, async () => {
		const legacyReferee = checked(
			previewReviewExt({
				projectRoot: rootLegacy,
				action: "peer",
				payload: {
					phaseId: "01",
					mode: "referee",
					assignments: ["old-reviewer"],
					quorum: 1,
					summary: "Legacy referee mode peer report.",
				},
				clock,
			}),
		);
		const legacyReport = legacyReferee.data.report as Row;
		assert.equal(legacyReport.mode, "referee");
		assert.equal(legacyReport.seatPreset, undefined);
		assert.equal(legacyReport.quorum, 1);
		assert.equal(legacyReport.advisory, true);
		assert.equal(legacyReport.acceptance, false);
		assert.equal(legacyReport.dispatched, false);

		const legacyPanel = checked(
			previewReviewExt({
				projectRoot: rootLegacy,
				action: "peer",
				payload: {
					phaseId: "01",
					mode: "panel",
					assignments: assignmentsFor(["reader", "literature", "physics"]),
					quorum: 2,
					summary: "Legacy panel mode without seat preset.",
				},
				clock,
			}),
		);
		const panelReport = legacyPanel.data.report as Row;
		assert.equal(panelReport.mode, "panel");
		assert.equal(panelReport.seatPreset, undefined);
		assert.equal(panelReport.quorum, 2);

		const singlePreset = checked(
			previewReviewExt({
				projectRoot: rootLegacy,
				action: "peer",
				payload: {
					phaseId: "01",
					mode: "referee",
					seatPreset: "single",
					assignments: assignmentsFor(["reader"]),
					summary: "Single-seat peer report.",
				},
				clock,
			}),
		);
		assert.equal((singlePreset.data.report as Row).seatPreset, "single");
		assert.equal((singlePreset.data.report as Row).seats, 1);
		assert.equal((singlePreset.data.report as Row).quorum, 1);
	});

	const rootNeg = tempRoot();
	await withRoot(rootNeg, async () => {
		const before = snapshot(rootNeg);
		const negativePayloads: { label: string; payload: Row; pattern: RegExp }[] = [
			{
				label: "two assignments for three seats",
				payload: {
					phaseId: "01",
					mode: "panel",
					seatPreset: "three",
					assignments: assignmentsFor(["reader", "literature"]),
					summary: "bad",
				},
				pattern: /assignments count/,
			},
			{
				label: "four assignments for three seats",
				payload: {
					phaseId: "01",
					mode: "panel",
					seatPreset: "three",
					assignments: assignmentsFor(["reader", "literature", "math", "physics"]),
					summary: "bad",
				},
				pattern: /assignments count/,
			},
			{
				label: "six assignments for five seats",
				payload: {
					phaseId: "01",
					mode: "panel",
					seatPreset: "five",
					assignments: assignmentsFor(["a", "b", "c", "d", "e", "f"]),
					summary: "bad",
				},
				pattern: /assignments count/,
			},
			{
				label: "quorum exceeds three seats",
				payload: {
					phaseId: "01",
					mode: "panel",
					seatPreset: "three",
					assignments: assignmentsFor(["reader", "literature", "physics"]),
					quorum: 4,
					summary: "bad",
				},
				pattern: /quorum.*exceeds seat preset/,
			},
			{
				label: "quorum exceeds five seats",
				payload: {
					phaseId: "01",
					mode: "panel",
					seatPreset: "five",
					assignments: assignmentsFor(["a", "b", "c", "d", "e"]),
					quorum: 6,
					summary: "bad",
				},
				pattern: /quorum/,
			},
			{
				label: "quorum zero",
				payload: {
					phaseId: "01",
					mode: "panel",
					seatPreset: "three",
					assignments: assignmentsFor(["reader", "literature", "physics"]),
					quorum: 0,
					summary: "bad",
				},
				pattern: /quorum must be an integer/,
			},
			{
				label: "preset and seats disagree",
				payload: { phaseId: "01", mode: "panel", seatPreset: "three", seats: 5, summary: "bad" },
				pattern: /disagree/,
			},
			{
				label: "invalid preset name",
				payload: { phaseId: "01", mode: "panel", seatPreset: "seven", summary: "bad" },
				pattern: /seatPreset/,
			},
			{
				label: "invalid seat count",
				payload: { phaseId: "01", mode: "panel", seats: 4, summary: "bad" },
				pattern: /seats/,
			},
			{
				label: "duplicate assignment seat",
				payload: {
					phaseId: "01",
					mode: "panel",
					seatPreset: "three",
					assignments: [
						{ reviewerId: "r1", seat: "reader", role: "reader" },
						{ reviewerId: "r2", seat: "reader", role: "literature" },
						{ reviewerId: "r3", seat: "physics", role: "physics" },
					],
					summary: "bad",
				},
				pattern: /duplicate assignment seat/,
			},
			{
				label: "packet claims acceptance",
				payload: {
					phaseId: "01",
					mode: "panel",
					seatPreset: "three",
					assignments: assignmentsFor(["reader", "literature", "physics"]),
					packet: { schemaVersion: "pg-peer-packet-1", summary: "bad packet", advisory: true, acceptance: true },
					summary: "bad",
				},
				pattern: /acceptance/,
			},
		];
		for (const entry of negativePayloads) {
			const result = previewReviewExt({
				projectRoot: rootNeg,
				action: "peer",
				payload: entry.payload,
				clock,
			});
			const error = failed(result, entry.pattern);
			assert.equal(error.code, "INVALID_INPUT", entry.label);
		}
		// Confirmation mismatch on a valid preview also writes nothing.
		const validPreview = checked(
			previewReviewExt({
				projectRoot: rootNeg,
				action: "peer",
				payload: {
					phaseId: "01",
					mode: "panel",
					seatPreset: "three",
					assignments: assignmentsFor(["reader", "literature", "physics"]),
					summary: "valid preview",
				},
				clock,
			}),
		);
		const wrongConfirm = await applyWithRoot(rootNeg, () =>
			applyReviewExt({
				projectRoot: rootNeg,
				action: "peer",
				payload: {
					phaseId: "01",
					mode: "panel",
					seatPreset: "three",
					assignments: assignmentsFor(["reader", "literature", "physics"]),
					summary: "valid preview",
				},
				confirm: { previewDigest: "sha256:stale", baseStateHash: validPreview.baseStateHash },
				actor: { kind: "user", source: "host" },
				clock,
			}),
		);
		assert.equal(failed(wrongConfirm, /preview|digest/i).code, "CONFLICT");
		assert.equal(existsSync(reportsDir(rootNeg)), false, "negative peer inputs must write nothing");
		assert.deepEqual(snapshot(rootNeg), before, "negative peer controls must leave state unchanged");
	});
});

test("peer/deep_review findings fail closed on missing/empty locator/claim/conditions while legacy reports remain readable", async (t) => {
	const root = makeRoot();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	await withRoot(root, async () => {
		const validFinding = {
			message: "The claimed error bound is unsupported.",
			locator: "Sec. 3, Eq. (4), p. 5",
			claim: "The statistical error is negligible compared with the signal.",
			conditions: "For L >= 12 within the stated fitting window.",
			basis: "Exact error propagation in Appendix A",
			evidenceRefs: ["https://example.org/paper"],
			counterEvidence: "Monte Carlo error grows at L = 40.",
			impact: "Weakens the central quantitative claim.",
			minimalRevision: "Add an error-budget table and qualify the claim.",
		};
		const peerPreview = checked(
			previewReviewExt({
				projectRoot: root,
				action: "peer",
				payload: {
					phaseId: "01",
					mode: "referee",
					summary: "Peer report with structured findings.",
					findings: [validFinding],
				},
				clock,
			}),
		);
		const peerReport = peerPreview.data.report as Row;
		const storedFinding = (peerReport.findings as Row[])[0]!;
		assert.equal(storedFinding.locator, validFinding.locator);
		assert.equal(storedFinding.claim, validFinding.claim);
		assert.equal(storedFinding.conditions, validFinding.conditions);
		assert.equal(storedFinding.basis, validFinding.basis);
		assert.deepEqual(storedFinding.evidenceRefs, validFinding.evidenceRefs);
		assert.equal(peerReport.advisory, true);
		assert.equal(peerReport.acceptance, false);
		assert.equal(peerReport.dispatched, false);

		const unknownFieldFinding = checked(
			previewReviewExt({
				projectRoot: root,
				action: "deep_review",
				payload: {
					phaseId: "01",
					mode: "single",
					target: "manuscript",
					summary: "Deep review with explicit unknown fields.",
					findings: [
						{
							message: "Methods-only critique without page locator.",
							locator: "unknown",
							claim: "unknown: original claim not quoted",
							conditions: "",
							conditionsReason: "applicable conditions are not defined for this methods note",
							uncovered: true,
						},
					],
				},
				clock,
			}),
		);
		const deepFinding = ((unknownFieldFinding.data.report as Row).findings as Row[])[0]!;
		assert.equal(deepFinding.locator, "unknown");
		assert.equal(deepFinding.claim, "unknown: original claim not quoted");
		assert.equal(deepFinding.uncovered, true);
		assert.equal(
			(deepFinding.fieldNotes as Row).conditions,
			"applicable conditions are not defined for this methods note",
		);

		const beforeBad = snapshot(root);
		const missingCases: { label: string; finding: Row; pattern: RegExp }[] = [
			{
				label: "missing locator",
				finding: { message: "m", claim: "c", conditions: "x", basis: "b" },
				pattern: /locator/,
			},
			{
				label: "missing claim",
				finding: { message: "m", locator: "l", conditions: "x", basis: "b" },
				pattern: /claim/,
			},
			{
				label: "missing conditions",
				finding: { message: "m", locator: "l", claim: "c", basis: "b" },
				pattern: /conditions/,
			},
			{
				label: "empty locator",
				finding: { message: "m", locator: "", claim: "c", conditions: "x", basis: "b" },
				pattern: /locator/,
			},
			{
				label: "non-string locator",
				finding: { message: "m", locator: 42, claim: "c", conditions: "x", basis: "b" },
				pattern: /locator/,
			},
			{
				label: "empty claim without unknown marker",
				finding: { message: "m", locator: "l", claim: "", conditions: "x", basis: "b" },
				pattern: /claim/,
			},
			{
				label: "whitespace conditions without explanation",
				finding: { message: "m", locator: "l", claim: "c", conditions: "   ", basis: "b" },
				pattern: /conditions/,
			},
			{
				label: "missing basis/evidenceRefs/uncovered",
				finding: { message: "m", locator: "l", claim: "c", conditions: "x" },
				pattern: /basis|evidenceRefs|uncovered/,
			},
		];
		for (const entry of missingCases) {
			const result = previewReviewExt({
				projectRoot: root,
				action: "peer",
				payload: {
					phaseId: "01",
					mode: "referee",
					summary: "bad finding",
					findings: [entry.finding],
				},
				clock,
			});
			const error = failed(result, entry.pattern);
			assert.equal(error.code, "INVALID_INPUT", entry.label);
		}
		const stringFindings = previewReviewExt({
			projectRoot: root,
			action: "peer",
			payload: { phaseId: "01", mode: "referee", summary: "bad", findings: ["free text finding"] },
			clock,
		});
		assert.equal(failed(stringFindings, /findings entries/).code, "INVALID_INPUT");
		const deepMissing = previewReviewExt({
			projectRoot: root,
			action: "deep_review",
			payload: {
				phaseId: "01",
				mode: "single",
				summary: "deep bad",
				findings: [{ message: "m", claim: "c", conditions: "x", basis: "b" }],
			},
			clock,
		});
		assert.equal(failed(deepMissing, /locator/).code, "INVALID_INPUT");
		const applyBad = await applyWithRoot(root, () =>
			applyReviewExt({
				projectRoot: root,
				action: "peer",
				payload: {
					phaseId: "01",
					mode: "referee",
					summary: "bad apply",
					findings: [{ message: "m", claim: "c", conditions: "x", basis: "b" }],
				},
				confirm: { previewDigest: "sha256:stale", baseStateHash: "sha256:stale" },
				actor: { kind: "user", source: "host" },
				clock,
			}),
		);
		assert.equal(failed(applyBad, /locator/).code, "INVALID_INPUT");
		assert.equal(existsSync(reportsDir(root)), false, "invalid findings must write nothing");
		assert.deepEqual(snapshot(root), beforeBad, "invalid findings must leave files unchanged");

		// Old peer report (legacy finding without structured fields) stays readable.
		const initialPreview = checked(
			previewReviewExt({
				projectRoot: root,
				action: "peer",
				payload: {
					phaseId: "01",
					mode: "referee",
					summary: "Legacy peer report.",
					packet: {
						schemaVersion: "pg-peer-packet-1",
						summary: "legacy packet",
						advisory: true,
						acceptance: false,
					},
				},
				clock,
			}),
		);
		const modern = initialPreview.data.report as Row;
		const legacyUnsigned: Row = { ...modern };
		delete legacyUnsigned.reportHash;
		legacyUnsigned.findings = [{ message: "legacy finding without locator", classification: "semantic" }];
		legacyUnsigned.uncovered = [];
		delete legacyUnsigned.onlineVerification;
		const legacyReportHash = `sha256:${sha256Hex(canonicalJson(legacyUnsigned))}`;
		const legacyReport = { ...legacyUnsigned, reportHash: legacyReportHash };
		mkdirSync(reportsDir(root), { recursive: true });
		writeFileSync(reportPathFor(root, "peer-referee.json"), formatJson(legacyReport));
		const legacyPreview = checked(
			previewReviewExt({
				projectRoot: root,
				action: "peer",
				payload: {
					phaseId: "01",
					mode: "referee",
					summary: "Legacy peer report.",
					packet: {
						schemaVersion: "pg-peer-packet-1",
						summary: "legacy packet",
						advisory: true,
						acceptance: false,
					},
				},
				clock,
			}),
		);
		assert.equal(legacyPreview.changed, false, "unchanged legacy report must not be forced rewritten");
		const legacyLoaded = legacyPreview.data.report as Row;
		assert.equal(legacyLoaded.reportHash, legacyReportHash);
		assert.deepEqual((legacyLoaded.findings as Row[])[0], {
			message: "legacy finding without locator",
			classification: "semantic",
		});
		assert.equal(legacyLoaded.advisory, true);
		assert.equal(legacyLoaded.acceptance, false);
	});
});

test("peer onlineChecks send only public identifiers/URLs and record verified/uncovered with offline/disabled/failure reasons", async (t) => {
	const roots: string[] = [];
	const tempRoot = (): string => {
		const root = makeRoot();
		roots.push(root);
		return root;
	};
	t.after(() => {
		for (const root of roots) rmSync(root, { recursive: true, force: true });
	});

	const secretBody = "UNPUBLISHED_MANUSCRIPT_SENTINEL_7QZ";
	const localPath = "/home/exampleuser/secret-account/draft/main.tex";
	const secretToken = "cookie=session-sentinel-9f3k";
	const publicDoi = "10.1103/PhysRevB.101.014001";
	const offlineDoi = "10.9999/mock.offline.1";
	const publicQuery = "two dimensional Ising critical exponent";
	const publicUrl = "https://example.org/paper";
	const failingQuery = "public query that fails";
	const failingUrl = "https://example.org/fail-url";

	const root = tempRoot();
	await withRoot(root, async () => {
		const port = new MockWebPort();
		port.failIdentifiers.add(offlineDoi);
		port.failQueries.add(failingQuery);
		port.failUrls.add(failingUrl);
		const payload: Row = {
			phaseId: "01",
			mode: "panel",
			seatPreset: "three",
			assignments: assignmentsFor(["reader", "literature", "physics"]),
			summary: "Advisory peer report with online verification.",
			report: `${secretBody}; local draft at ${localPath}`,
			onlineChecks: [
				{
					claimId: "C1",
					identifiers: [publicDoi],
					query: publicQuery,
					sources: [publicUrl],
					manuscriptExcerpt: secretBody,
					localPath,
					token: secretToken,
				},
				{ claimId: "C2", identifiers: [offlineDoi] },
				{
					claimId: "C3",
					query: `${secretBody} ${localPath}`,
					identifiers: [localPath],
					sources: ["file:///home/exampleuser/secret-account/draft/main.tex"],
				},
				{ claimId: "C4", query: failingQuery },
				{ claimId: "C5", sources: [failingUrl] },
			],
		};
		const previewResult = await withRoot(root, () =>
			previewReviewExt({ projectRoot: root, action: "peer", payload, clock, web: port }),
		);
		const preview = checked(previewResult);
		const report = preview.data.report as Row;
		assert.equal(report.advisory, true);
		assert.equal(report.acceptance, false);
		assert.equal(report.dispatched, false);
		const online = report.onlineVerification as Row[];
		assert.equal(online.length, 5);

		const c1 = online.find((entry) => entry.claimId === "C1")!;
		assert.equal(c1.status, "verified");
		assert.equal(c1.found, true);
		assert.equal(typeof c1.retrievedAt, "string");
		const c1Refs = c1.evidenceRefs as string[];
		assert.ok(c1Refs.includes(publicDoi));
		assert.ok(c1Refs.includes(publicUrl));
		assert.ok(c1Refs.includes("https://example.org/hit"));
		const c1Inputs = c1.publicInputs as Row;
		assert.equal(c1Inputs.query, publicQuery);
		assert.deepEqual(c1Inputs.identifiers, [publicDoi]);
		assert.deepEqual(c1Inputs.sources, [publicUrl]);
		assert.deepEqual(Object.keys(c1Inputs).sort(), ["identifiers", "query", "sources"]);

		const c2 = online.find((entry) => entry.claimId === "C2")!;
		assert.equal(c2.status, "uncovered");
		assert.equal(c2.found, false);
		assert.match(String(c2.reason), /offline|IO_FAILED|failed/i);

		const c3 = online.find((entry) => entry.claimId === "C3")!;
		assert.equal(c3.status, "uncovered");
		assert.equal(c3.found, false);
		assert.match(String(c3.reason), /withheld|public/i);
		assert.equal(c3.publicInputs, undefined);

		const c4 = online.find((entry) => entry.claimId === "C4")!;
		assert.equal(c4.status, "uncovered");
		assert.equal(c4.found, false);
		assert.match(String(c4.reason), /failed|offline|search/i);

		const c5 = online.find((entry) => entry.claimId === "C5")!;
		assert.equal(c5.status, "uncovered");
		assert.equal(c5.found, false);
		assert.match(String(c5.reason), /failed|offline|fetch/i);
		assert.deepEqual((c5.publicInputs as Row).sources, [failingUrl]);

		const uncovered = report.uncovered as string[];
		for (const id of ["C2", "C3", "C4", "C5"]) {
			assert.ok(
				uncovered.some((item) => item.includes(`${id}:`)),
				`uncovered must include ${id}`,
			);
		}
		assert.equal(
			uncovered.some((item) => item.includes("C1:")),
			false,
			"verified check must not be listed uncovered",
		);
		const onlineJson = JSON.stringify(online);
		for (const sentinel of [secretBody, localPath, secretToken, "cookie", "token", "main.tex", "project/"]) {
			assert.equal(onlineJson.includes(sentinel), false, `onlineVerification leaked ${sentinel}`);
		}

		const allowedPublicStrings = new Set([
			publicQuery,
			failingQuery,
			publicDoi,
			offlineDoi,
			publicUrl,
			failingUrl,
			"doi",
		]);
		const portCallsJson = JSON.stringify(port.calls);
		for (const sentinel of [
			secretBody,
			localPath,
			secretToken,
			"cookie",
			"token",
			"main.tex",
			"project/",
			"secret-account",
			"sentinel",
		]) {
			assert.equal(portCallsJson.includes(sentinel), false, `web port received sensitive text ${sentinel}`);
		}
		for (const call of port.calls) {
			for (const value of stringLeaves(call.input)) {
				assert.ok(allowedPublicStrings.has(value), `web port received non-public input: ${value}`);
			}
			if (call.method === "search") assert.deepEqual(Object.keys(call.input), ["query"]);
			if (call.method === "verifyIdentifier")
				assert.deepEqual(Object.keys(call.input).sort(), ["identifier", "kind"]);
			if (call.method === "fetchUrl") assert.deepEqual(Object.keys(call.input), ["url"]);
		}
		assert.ok(port.calls.some((call) => call.method === "search" && call.input.query === publicQuery));
		const methods = port.calls.map((call) => call.method);
		assert.ok(methods.includes("search"));
		assert.ok(methods.includes("verifyIdentifier"));
		assert.ok(methods.includes("fetchUrl"));
		const verifyInputs = port.calls
			.filter((call) => call.method === "verifyIdentifier")
			.map((call) => call.input.identifier)
			.sort();
		assert.deepEqual(verifyInputs, [publicDoi, offlineDoi].sort());

		const stateBefore = readFileSync(statePathFor(root), "utf8");
		const applyPort = new MockWebPort();
		applyPort.failIdentifiers.add(offlineDoi);
		applyPort.failQueries.add(failingQuery);
		applyPort.failUrls.add(failingUrl);
		const applied = checked(
			await applyWithRoot(root, () =>
				applyReviewExt({
					projectRoot: root,
					action: "peer",
					payload,
					confirm: { previewDigest: preview.previewDigest, baseStateHash: preview.baseStateHash },
					actor: { kind: "user", source: "host" },
					clock,
					web: applyPort,
				}),
			),
		) as Row;
		assert.equal(applied.advisory, true);
		assert.equal(applied.acceptance, false);
		const stored = JSON.parse(readFileSync(reportPathFor(root, "peer-panel.json"), "utf8")) as Row;
		assert.equal(stored.advisory, true);
		assert.equal(stored.acceptance, false);
		assert.equal(stored.dispatched, false);
		assert.equal(stored.autoAccepted, false);
		const storedOnline = stored.onlineVerification as Row[];
		assert.equal(storedOnline.find((entry) => entry.claimId === "C1")?.status, "verified");
		assert.equal(storedOnline.find((entry) => entry.claimId === "C2")?.status, "uncovered");
		assert.equal(storedOnline.find((entry) => entry.claimId === "C3")?.status, "uncovered");
		assert.ok((stored.uncovered as string[]).some((item) => item.includes("C2:")));
		assert.equal(existsSync(join(root, "phases", "01-energy", "CLOSE.json")), false);
		assert.equal(existsSync(join(root, "phases", "01-energy", "REVIEW.json")), false);
		assert.equal(readFileSync(statePathFor(root), "utf8"), stateBefore);
		assert.equal(nodeStatus(root), "in_review");
		assert.equal(JSON.stringify(applyPort.calls).includes(secretBody), false);
		assert.equal(JSON.stringify(applyPort.calls).includes(localPath), false);
		assert.equal(JSON.stringify(applyPort.calls).includes(secretToken), false);
	});

	const rootDisabled = tempRoot();
	await withRoot(rootDisabled, async () => {
		const disabledPort = new MockWebPort();
		disabledPort.disabled = true;
		const disabledPayload: Row = {
			phaseId: "01",
			mode: "referee",
			summary: "Peer report with disabled web connector.",
			onlineChecks: [
				{ claimId: "D1", identifiers: [publicDoi] },
				{ claimId: "D2", identifiers: [offlineDoi] },
			],
		};
		const disabledPreview = checked(
			await withRoot(rootDisabled, () =>
				previewReviewExt({
					projectRoot: rootDisabled,
					action: "peer",
					payload: disabledPayload,
					clock,
					web: disabledPort,
				}),
			),
		);
		const disabledReport = disabledPreview.data.report as Row;
		const disabledOnline = disabledReport.onlineVerification as Row[];
		assert.equal(disabledPort.calls.length, 0, "disabled web port must not be called");
		assert.equal(disabledOnline.length, 2);
		for (const entry of disabledOnline) {
			assert.equal(entry.status, "uncovered");
			assert.equal(entry.found, false);
			assert.match(String(entry.reason), /disabled/);
		}
		assert.ok((disabledReport.uncovered as string[]).some((item) => item.includes("D1:")));
		assert.ok((disabledReport.uncovered as string[]).some((item) => item.includes("D2:")));
		assert.equal(disabledReport.advisory, true);
		assert.equal(disabledReport.acceptance, false);
		assert.equal(disabledReport.dispatched, false);

		const noWebPreview = checked(
			previewReviewExt({
				projectRoot: rootDisabled,
				action: "deep_review",
				payload: {
					phaseId: "01",
					mode: "single",
					summary: "Deep review without web port.",
					onlineChecks: [{ claimId: "N1", identifiers: [publicDoi] }],
				},
				clock,
			}),
		);
		const noWebReport = noWebPreview.data.report as Row;
		const noWebOnline = noWebReport.onlineVerification as Row[];
		assert.equal(noWebOnline.length, 1);
		assert.equal(noWebOnline[0]!.status, "uncovered");
		assert.match(String(noWebOnline[0]!.reason), /unavailable|offline/);
		assert.ok((noWebReport.uncovered as string[]).some((item) => item.includes("N1:")));
	});
});

async function openReviewHost(t: TestContext, options: { readonly web?: WebConnectorPort } = {}) {
	const root = mkdtempSync(join(tmpdir(), "stage3-review-peer-host-wired-"));
	let host: RuntimeHost | undefined;
	t.after(async () => {
		try {
			if (host) await host.dispose();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const project = join(cwd, "project");
	const work = join(cwd, "work");
	for (const dir of [cwd, project, work, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	seedProject(project);
	const statePath = join(project, "state", "state.json");
	const seedState = JSON.parse(readFileSync(statePath, "utf8")) as Row;
	const workflow = seedState.workflow as { nodes: Row[] };
	const node = workflow.nodes[0] as Row;
	node.status = "in_review";
	const keyInfo = node.keyInfo as Row;
	keyInfo.planState = "done";
	writeFileSync(statePath, JSON.stringify(seedState, null, 2));
	mkdirSync(join(project, "phases", "01-energy", "work"), { recursive: true });
	writeFileSync(join(project, "phases", "01-energy", "work", "result.txt"), "result");
	writeFileSync(
		join(agentDir, "workflow.json"),
		JSON.stringify({
			schemaVersion: 3,
			projectRoot: project,
			...(options.web !== undefined ? { connectors: { web: { enabled: true } } } : {}),
		}),
	);
	const state = { approvals: 0, confirms: 0 };
	host = await createRuntimeHost({
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir, PATH: "/usr/bin:/bin" },
		workflow: "local",
		workflowWriteRoot: work,
		...(options.web !== undefined ? { workflowConnectorPorts: { web: options.web } } : {}),
		session: { tools: ["workflow_read", "workflow_apply"] },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "synthetic review peer host fixture" }),
		approvalPort: {
			async requestApproval(request) {
				state.approvals += 1;
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				assert.equal(request.kind, "workflow_apply");
				state.confirms += 1;
				return { requestId: request.requestId, action: "approve" };
			},
		},
	});
	const activeHost = host;
	return {
		root,
		project,
		host: activeHost,
		state,
		applyReview: (payload: Row) => activeHost.runtime.executeTool("workflow_apply", { op: "review", payload }),
	};
}

function envelope(result: ToolResult): {
	readonly ok: boolean;
	readonly op: string;
	readonly outcome: string;
	readonly write?: boolean;
	readonly result?: unknown;
	readonly error?: { readonly code: string; readonly message: string };
} {
	const value = result.details as
		| {
				readonly ok: boolean;
				readonly op: string;
				readonly outcome: string;
				readonly write?: boolean;
				readonly result?: unknown;
				readonly error?: { readonly code: string; readonly message: string };
		  }
		| undefined;
	assert.ok(value, JSON.stringify(result).slice(0, 800));
	assert.equal(result.isError === true, !value.ok, JSON.stringify(result).slice(0, 800));
	return value;
}

test("host workflow_apply review peer enforces strict findings, stays advisory, and never auto-closes or advances the phase", async (t) => {
	const h = await openReviewHost(t);
	const stateBefore = readFileSync(join(h.project, "state", "state.json"), "utf8");
	const validFinding = {
		message: "The claimed error bound is unsupported.",
		locator: "Sec. 3, Eq. (4), p. 5",
		claim: "The statistical error is negligible compared with the signal.",
		conditions: "For L >= 12 within the stated fitting window.",
		basis: "Exact error propagation in Appendix A",
		evidenceRefs: ["phases/01-energy/work/result.txt"],
	};
	const invalidPayload: Row = {
		action: "peer",
		phaseId: "01",
		mode: "panel",
		assignments: assignmentsFor(["reader", "literature", "physics"]),
		quorum: 2,
		summary: "Host peer report with invalid finding.",
		findings: [{ message: "m", claim: "c", conditions: "x", basis: "b" }],
	};
	const invalidValidation = validateApplyToolInput({ op: "review", payload: invalidPayload });
	assert.equal(invalidValidation.ok, true, invalidValidation.ok ? "" : invalidValidation.message);
	const beforeInvalid = snapshot(h.project);
	const invalidResult = envelope(await h.applyReview(invalidPayload));
	assert.equal(invalidResult.ok, false);
	assert.equal(invalidResult.error?.code, "INVALID_INPUT");
	assert.match(invalidResult.error?.message ?? "", /locator/);
	assert.equal(h.state.confirms, 0, "invalid findings must fail before confirmation");
	assert.equal(existsSync(reportsDir(h.project)), false, "invalid findings must write nothing");
	assert.deepEqual(snapshot(h.project), beforeInvalid);

	const payload: Row = {
		action: "peer",
		phaseId: "01",
		mode: "panel",
		assignments: assignmentsFor(["reader", "literature", "physics"]),
		quorum: 2,
		summary: "Host peer report (advisory).",
		findings: [validFinding],
	};
	const validation = validateApplyToolInput({ op: "review", payload });
	assert.equal(validation.ok, true, validation.ok ? "" : validation.message);
	const applied = envelope(await h.applyReview(payload));
	assert.equal(applied.ok, true, JSON.stringify(applied).slice(0, 800));
	assert.equal(applied.outcome, "committed");
	assert.equal(h.state.confirms, 1);
	const result = applied.result as Row;
	assert.equal(result.advisory, true);
	assert.equal(result.acceptance, false);
	const stored = JSON.parse(readFileSync(reportPathFor(h.project, "peer-panel.json"), "utf8")) as Row;
	assert.equal(stored.advisory, true);
	assert.equal(stored.acceptance, false);
	assert.equal(stored.dispatched, false);
	assert.equal(stored.autoAccepted, false);
	assert.equal(stored.mode, "panel");
	assert.equal(stored.quorum, 2);
	assert.equal((stored.assignments as Row[]).length, 3);
	const storedFinding = (stored.findings as Row[])[0]!;
	assert.equal(storedFinding.locator, validFinding.locator);
	assert.equal(storedFinding.claim, validFinding.claim);
	assert.equal(storedFinding.conditions, validFinding.conditions);
	assert.equal(existsSync(join(h.project, "phases", "01-energy", "CLOSE.json")), false);
	assert.equal(existsSync(join(h.project, "phases", "01-energy", "REVIEW.json")), false);
	assert.equal(readFileSync(join(h.project, "state", "state.json"), "utf8"), stateBefore);
	assert.equal(nodeStatus(h.project), "in_review");
});

test("host workflow_apply review peer runs seatPreset and onlineChecks end to end with injected web port", async (t) => {
	const web = new MockWebPort();
	const h = await openReviewHost(t, { web });
	const base: Row = {
		action: "peer",
		phaseId: "01",
		mode: "panel",
		assignments: assignmentsFor(["reader", "literature", "physics"]),
		quorum: 3,
		summary: "Host wired peer report (advisory).",
	};
	const seatPayload: Row = { ...base, seatPreset: "three" };
	const onlinePayload: Row = {
		...base,
		onlineChecks: [{ claimId: "H1", identifiers: ["10.1103/PhysRevB.101.014001"], query: "public host peer query" }],
	};
	const seatValidation = validateApplyToolInput({ op: "review", payload: seatPayload });
	const onlineValidation = validateApplyToolInput({ op: "review", payload: onlinePayload });
	const stateBefore = readFileSync(join(h.project, "state", "state.json"), "utf8");

	assert.equal(seatValidation.ok, true, seatValidation.ok ? "" : seatValidation.message);
	assert.equal(onlineValidation.ok, true, onlineValidation.ok ? "" : onlineValidation.message);
	const onlineApplied = envelope(await h.applyReview(onlinePayload));
	assert.equal(onlineApplied.ok, true, JSON.stringify(onlineApplied).slice(0, 800));
	assert.equal(onlineApplied.outcome, "committed");
	assert.equal(h.state.confirms, 1);
	const onlineResult = onlineApplied.result as Row;
	assert.equal(onlineResult.advisory, true);
	assert.equal(onlineResult.acceptance, false);
	const storedOnline = JSON.parse(readFileSync(reportPathFor(h.project, "peer-panel.json"), "utf8")) as Row;
	assert.equal(storedOnline.advisory, true);
	assert.equal(storedOnline.acceptance, false);
	assert.equal(storedOnline.dispatched, false);
	const entries = storedOnline.onlineVerification as Row[];
	const h1 = entries.find((entry) => entry.claimId === "H1");
	assert.ok(h1, "host onlineChecks must persist onlineVerification entries");
	assert.equal(h1.status, "verified", "host review wiring must forward the injected web port");
	assert.equal(h1.found, true);
	assert.ok((h1.evidenceRefs as string[]).includes("10.1103/PhysRevB.101.014001"));
	assert.ok((h1.publicInputs as Row).query === "public host peer query");
	assert.equal(web.calls.length > 0, true, "host review onlineChecks must call the injected web port");
	for (const call of web.calls) {
		for (const value of stringLeaves(call.input)) {
			assert.ok(
				["public host peer query", "10.1103/PhysRevB.101.014001", "doi"].includes(value),
				`host web port received unexpected input: ${value}`,
			);
		}
	}
	assert.equal(existsSync(join(h.project, "phases", "01-energy", "CLOSE.json")), false);
	assert.equal(existsSync(join(h.project, "phases", "01-energy", "REVIEW.json")), false);
	assert.equal(readFileSync(join(h.project, "state", "state.json"), "utf8"), stateBefore);
	assert.equal(nodeStatus(h.project), "in_review");

	const seatApplied = envelope(await h.applyReview(seatPayload));
	assert.equal(seatApplied.ok, true, JSON.stringify(seatApplied).slice(0, 800));
	assert.equal(seatApplied.outcome, "committed");
	const storedSeat = JSON.parse(readFileSync(reportPathFor(h.project, "peer-panel.json"), "utf8")) as Row;
	assert.equal(storedSeat.seatPreset, "three");
	assert.equal(storedSeat.seats, 3);
	assert.equal(storedSeat.quorum, 3);
	assert.equal(storedSeat.advisory, true);
	assert.equal(storedSeat.acceptance, false);
	assert.equal(readFileSync(join(h.project, "state", "state.json"), "utf8"), stateBefore);
	assert.equal(nodeStatus(h.project), "in_review");
});
