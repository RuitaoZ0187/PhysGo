import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WebConnectorPort } from "../src/engine/contracts/connectors.ts";
import type { WorkflowResult } from "../src/engine/contracts/ports.ts";
import { withReadRoots, withWriteAccess } from "../src/engine/files.ts";
import { failResult, okRead } from "../src/engine/result.ts";
import { applyReviewExt, PEER_SEAT_PRESETS, PEER_SEATS, previewReviewExt } from "../src/engine/review-ext/index.ts";
import { canonicalJson, formatJson, sha256Hex } from "../src/engine/storage/index.ts";
import { seedProject } from "./fixture.ts";

type Row = Record<string, unknown>;

const CLOCK_NOW = "2026-12-29T10:00:00.000Z";

const clock = { now: () => CLOCK_NOW };

let writeSequence = 0;

function writeContext(root: string) {
	const sequence = ++writeSequence;
	return {
		projectRoot: root,
		sessionId: "stage3-review-peer",
		toolCallId: `stage3-review-peer-${sequence}`,
		digest: `stage3-review-peer-digest-${sequence}`,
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

function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "stage3-review-peer-"));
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

function reportPathFor(root: string, file: string): string {
	return join(root, "phases", "01-energy", "reviews", file);
}

function reportsDir(root: string): string {
	return join(root, "phases", "01-energy", "reviews");
}

class MockWebPort implements WebConnectorPort {
	readonly kind = "web" as const;

	disabled = false;

	readonly calls: { method: string; input: Row }[] = [];

	readonly failIdentifiers = new Set<string>();

	fetchMode: "ok" | "missingData" | "emptyContent" | "mismatchUrl" | "invalidResult" | "tooLong" = "ok";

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
			return failResult({
				code: "IO_FAILED",
				message: "mock offline verification",
			});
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
		if (this.fetchMode === "missingData") {
			return okRead({} as { readonly url: string; readonly content: string; readonly fetchedAt: string });
		}
		if (this.fetchMode === "emptyContent") {
			return okRead({ url: input.url, content: "", fetchedAt: CLOCK_NOW });
		}
		if (this.fetchMode === "mismatchUrl") {
			return okRead({ url: "https://example.org/other-paper", content: "public page", fetchedAt: CLOCK_NOW });
		}
		if (this.fetchMode === "invalidResult") {
			return { ok: true, outcome: "read_only" } as unknown as WorkflowResult<{
				readonly url: string;
				readonly content: string;
				readonly fetchedAt: string;
			}>;
		}
		if (this.fetchMode === "tooLong") {
			return okRead({ url: input.url, content: "x".repeat(1_000_001), fetchedAt: CLOCK_NOW });
		}
		return okRead({
			url: input.url,
			content: "public synthetic page",
			fetchedAt: CLOCK_NOW,
		});
	}
}

test("peer seat presets support single/three/five seats, seat assignments, and quorum validation", async () => {
	assert.deepEqual(PEER_SEATS, { single: 1, three: 3, five: 5 });
	assert.equal(PEER_SEAT_PRESETS.three, 3);
	const root = makeRoot();
	try {
		await withRoot(root, async () => {
			const threeAssignments = assignmentsFor(["reader", "literature", "physics"]);
			const p3 = checked(
				previewReviewExt({
					projectRoot: root,
					action: "peer",
					payload: {
						phaseId: "01",
						mode: "panel",
						seatPreset: "three",
						assignments: threeAssignments,
						summary: "Three-seat simulated peer report (advisory).",
					},
					clock,
				}),
			);
			const r3 = p3.data.report as Row;
			assert.equal(r3.mode, "panel");
			assert.equal(r3.seatPreset, "three");
			assert.equal(r3.seats, 3);
			assert.equal(r3.quorum, 3);
			assert.equal(r3.advisory, true);
			assert.equal(r3.acceptance, false);
			assert.equal(r3.dispatched, false);
			assert.equal(r3.autoAccepted, false);
			assert.equal(p3.changed, true);
			const a3 = r3.assignments as Row[];
			assert.deepEqual(
				a3.map((item) => [item.reviewerId, item.seat, item.role, item.status]),
				[
					["reviewer-1", "reader", "reader", "assigned_advisory"],
					["reviewer-2", "literature", "literature", "assigned_advisory"],
					["reviewer-3", "physics", "physics", "assigned_advisory"],
				],
			);
			assert.equal(existsSync(reportsDir(root)), false, "preview must not write reports");

			const applied = checked(
				await applyWithRoot(root, () =>
					applyReviewExt({
						projectRoot: root,
						action: "peer",
						payload: {
							phaseId: "01",
							mode: "panel",
							seatPreset: "three",
							assignments: threeAssignments,
							summary: "Three-seat simulated peer report (advisory).",
						},
						confirm: { previewDigest: p3.previewDigest, baseStateHash: p3.baseStateHash },
						actor: { kind: "user", source: "host" },
						clock,
					}),
				),
			);
			const appliedResult = applied as Row;
			assert.equal(appliedResult.advisory, true);
			assert.equal(appliedResult.acceptance, false);
			const storedPath = reportPathFor(root, "peer-panel.json");
			const stored = JSON.parse(readFileSync(storedPath, "utf8")) as Row;
			assert.equal(stored.advisory, true);
			assert.equal(stored.acceptance, false);
			assert.equal(stored.dispatched, false);
			assert.equal(stored.autoAccepted, false);
			assert.equal(stored.seatPreset, "three");
			assert.equal(stored.quorum, 3);
			assert.equal(existsSync(join(root, "phases", "01-energy", "CLOSE.json")), false);
			assert.equal(existsSync(join(root, "phases", "01-energy", "REVIEW.json")), false);
			const state = JSON.parse(readFileSync(join(root, "state", "state.json"), "utf8")) as Row;
			assert.equal(((state.workflow as Row).nodes as Row[])[0]!.status, "in_review");
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}

	const rootFive = makeRoot();
	try {
		await withRoot(rootFive, async () => {
			const fiveAssignments = assignmentsFor(["reader", "literature", "math", "physics", "significance"]);
			const p5 = checked(
				previewReviewExt({
					projectRoot: rootFive,
					action: "peer",
					payload: {
						phaseId: "01",
						mode: "panel",
						seatPreset: "five",
						assignments: fiveAssignments,
						quorum: 5,
						summary: "Five-seat simulated peer report (advisory).",
					},
					clock,
				}),
			);
			const r5 = p5.data.report as Row;
			assert.equal(r5.seatPreset, "five");
			assert.equal(r5.seats, 5);
			assert.equal(r5.quorum, 5);
			assert.equal((r5.assignments as Row[]).length, 5);

			// Explicit lower quorum within seats is allowed.
			const explicitLower = checked(
				previewReviewExt({
					projectRoot: rootFive,
					action: "peer",
					payload: {
						phaseId: "01",
						mode: "panel",
						seatPreset: "three",
						assignments: assignmentsFor(["reader", "literature", "physics"]),
						quorum: 2,
						summary: "Three-seat report with explicit quorum 2.",
					},
					clock,
				}),
			);
			assert.equal((explicitLower.data.report as Row).quorum, 2);

			// Preset without assignments defaults quorum to seat count.
			const presetOnly = checked(
				previewReviewExt({
					projectRoot: rootFive,
					action: "peer",
					payload: { phaseId: "01", mode: "referee", seatPreset: "three", summary: "Preset-only peer report." },
					clock,
				}),
			);
			const presetOnlyReport = presetOnly.data.report as Row;
			assert.equal(presetOnlyReport.seatPreset, "three");
			assert.equal(presetOnlyReport.quorum, 3);
			assert.deepEqual(presetOnlyReport.assignments, []);

			// Old mode compatibility without preset remains unchanged.
			const legacyMode = checked(
				previewReviewExt({
					projectRoot: rootFive,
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
			const legacyReport = legacyMode.data.report as Row;
			assert.equal(legacyReport.mode, "referee");
			assert.equal(legacyReport.seatPreset, undefined);
			assert.equal(legacyReport.quorum, 1);
		});
	} finally {
		rmSync(rootFive, { recursive: true, force: true });
	}

	const rootNeg = makeRoot();
	try {
		await withRoot(rootNeg, async () => {
			const negativePayloads: { label: string; payload: Row; pattern: RegExp }[] = [
				{
					label: "four assignments for three seats",
					payload: {
						phaseId: "01",
						mode: "panel",
						seatPreset: "three",
						assignments: assignmentsFor(["a", "b", "c", "d"]),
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
						assignments: assignmentsFor(["a", "b", "c"]),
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
					label: "two assignments for three seats",
					payload: {
						phaseId: "01",
						mode: "panel",
						seatPreset: "three",
						assignments: assignmentsFor(["a", "b"]),
						summary: "bad",
					},
					pattern: /assignments count/,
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
					label: "preset and seats disagree",
					payload: { phaseId: "01", mode: "panel", seatPreset: "three", seats: 5, summary: "bad" },
					pattern: /disagree/,
				},
				{
					label: "duplicate seat ids",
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
			assert.equal(existsSync(reportsDir(rootNeg)), false, "invalid peer presets must write nothing");
		});
	} finally {
		rmSync(rootNeg, { recursive: true, force: true });
	}
});

test("peer/deep_review findings are fail-closed on locator/claim/conditions/basis while old reports stay readable", async () => {
	const root = makeRoot();
	try {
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
			const peerResult = checked(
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
			const peerReport = peerResult.data.report as Row;
			const storedFinding = (peerReport.findings as Row[])[0]!;
			assert.equal(storedFinding.locator, validFinding.locator);
			assert.equal(storedFinding.claim, validFinding.claim);
			assert.equal(storedFinding.conditions, validFinding.conditions);
			assert.equal(storedFinding.basis, validFinding.basis);
			assert.deepEqual(storedFinding.evidenceRefs, validFinding.evidenceRefs);
			assert.equal(storedFinding.counterEvidence, validFinding.counterEvidence);
			assert.equal(storedFinding.impact, validFinding.impact);
			assert.equal(storedFinding.minimalRevision, validFinding.minimalRevision);
			assert.equal(peerReport.advisory, true);
			assert.equal(peerReport.acceptance, false);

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
			const deepReport = unknownFieldFinding.data.report as Row;
			const deepFinding = (deepReport.findings as Row[])[0]!;
			assert.equal(deepFinding.locator, "unknown");
			assert.equal(deepFinding.claim, "unknown: original claim not quoted");
			assert.equal(deepFinding.conditions, "");
			assert.equal(deepFinding.uncovered, true);
			assert.equal(
				(deepFinding.fieldNotes as Row).conditions,
				"applicable conditions are not defined for this methods note",
			);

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

			// Old peer report (legacy finding without structured fields) remains readable with valid reportHash.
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
			const legacyPreviewResult = previewReviewExt({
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
			});
			const legacyPreview = checked(legacyPreviewResult);
			assert.equal(legacyPreview.changed, false, "unchanged legacy report must not be forced rewritten");
			const legacyLoadedReport = legacyPreview.data.report as Row;
			assert.equal(legacyLoadedReport.reportHash, legacyReportHash);
			assert.deepEqual((legacyLoadedReport.findings as Row[])[0], {
				message: "legacy finding without locator",
				classification: "semantic",
			});
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("peer onlineChecks use only public identifiers/URLs and mark offline/unsafe/failed items uncovered", async () => {
	const root = makeRoot();
	try {
		await withRoot(root, async () => {
			const secretBody = "UNPUBLISHED_SECRET_BODY_DO_NOT_SEND";
			const localPath = "/home/exampleuser/secret/project/main.tex";
			const port = new MockWebPort();
			port.failIdentifiers.add("10.9999/mock.offline.1");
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
						identifiers: ["10.1103/PhysRevB.101.014001"],
						query: "two dimensional Ising critical exponent",
						sources: ["https://example.org/paper"],
						manuscriptExcerpt: secretBody,
						localPath,
					},
					{ claimId: "C2", identifiers: ["10.9999/mock.offline.1"] },
					{ claimId: "C3", query: `${secretBody} ${localPath}` },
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
			assert.equal(online.length, 3);
			const c1 = online.find((entry) => entry.claimId === "C1")!;
			assert.equal(c1.status, "verified");
			assert.equal(c1.found, true);
			assert.equal(typeof c1.retrievedAt, "string");
			const c1Refs = c1.evidenceRefs as string[];
			assert.ok(c1Refs.includes("10.1103/PhysRevB.101.014001"));
			assert.ok(c1Refs.includes("https://example.org/paper"));
			assert.equal((c1.publicInputs as Row).query, "two dimensional Ising critical exponent");
			const c2 = online.find((entry) => entry.claimId === "C2")!;
			assert.equal(c2.status, "uncovered");
			assert.equal(c2.found, false);
			assert.match(String(c2.reason), /offline|IO_FAILED|failed/i);
			const c3 = online.find((entry) => entry.claimId === "C3")!;
			assert.equal(c3.status, "uncovered");
			assert.equal(c3.found, false);
			assert.match(String(c3.reason), /withheld|public/i);
			assert.equal(c3.publicInputs, undefined);
			const uncovered = report.uncovered as string[];
			assert.ok(uncovered.some((item) => item.includes("C2:")));
			assert.ok(uncovered.some((item) => item.includes("C3:")));
			assert.equal(JSON.stringify(online).includes(secretBody), false);
			assert.equal(JSON.stringify(online).includes("/home/exampleuser"), false);
			assert.equal(JSON.stringify(online).includes("main.tex"), false);

			const portCalls = JSON.stringify(port.calls);
			assert.equal(portCalls.includes(secretBody), false, "sensitive manuscript text must never be sent");
			assert.equal(portCalls.includes("/home/exampleuser"), false, "local paths must never be sent");
			assert.equal(portCalls.includes("main.tex"), false);
			assert.equal(portCalls.includes("project/"), false);
			assert.equal(portCalls.includes("manuscript"), false);
			const methods = port.calls.map((call) => call.method);
			assert.ok(methods.includes("search"));
			assert.ok(methods.includes("verifyIdentifier"));
			assert.ok(methods.includes("fetchUrl"));
			const searchCall = port.calls.find((call) => call.method === "search");
			assert.equal(searchCall?.input.query, "two dimensional Ising critical exponent");
			assert.equal(searchCall?.input.query, "two dimensional Ising critical exponent");

			const applyPort = new MockWebPort();
			applyPort.failIdentifiers.add("10.9999/mock.offline.1");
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
			);
			const appliedResult = applied as Row;
			assert.equal(appliedResult.advisory, true);
			assert.equal(appliedResult.acceptance, false);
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
			const state = JSON.parse(readFileSync(join(root, "state", "state.json"), "utf8")) as Row;
			assert.equal(((state.workflow as Row).nodes as Row[])[0]!.status, "in_review");
			assert.equal(JSON.stringify(applyPort.calls).includes(secretBody), false);
			assert.equal(JSON.stringify(applyPort.calls).includes("/home/exampleuser"), false);
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}

	const rootDisabled = makeRoot();
	try {
		await withRoot(rootDisabled, async () => {
			const disabledPort = new MockWebPort();
			disabledPort.disabled = true;
			const checksPayload = {
				phaseId: "01",
				mode: "referee",
				summary: "Peer report with disabled web connector.",
				onlineChecks: [
					{ claimId: "D1", identifiers: ["10.1103/PhysRevB.101.014001"] },
					{ claimId: "D2", identifiers: ["10.1103/PhysRevB.102.014001"] },
				],
			};
			const disabledPreview = checked(
				await withRoot(rootDisabled, () =>
					previewReviewExt({
						projectRoot: rootDisabled,
						action: "peer",
						payload: checksPayload,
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

			// No web port injected (sync path) also records uncovered instead of claiming online verification.
			const noWebPreview = checked(
				previewReviewExt({
					projectRoot: rootDisabled,
					action: "deep_review",
					payload: {
						phaseId: "01",
						mode: "single",
						summary: "Deep review without web port.",
						onlineChecks: [{ claimId: "N1", identifiers: ["10.1103/PhysRevB.103.014001"] }],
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
	} finally {
		rmSync(rootDisabled, { recursive: true, force: true });
	}
});

test("peer onlineChecks reject credentials, local paths, and percent-encoded secrets without port calls or report leakage", async () => {
	const root = makeRoot();
	try {
		await withRoot(root, async () => {
			const port = new MockWebPort();
			const payload: Row = {
				phaseId: "01",
				mode: "referee",
				summary: "Security negative online checks.",
				onlineChecks: [
					{ claimId: "R1A", query: "Authorization Bearer sk-LEAKSECRET123" },
					{ claimId: "R1B", query: "%41uthorization%20Bearer%20sk-LEAKSECRET123" },
					{
						claimId: "R1C",
						sources: ["https://example.org/paper?file=/home/user/project/main.tex&token=sk-LEAKSECRET123"],
					},
					{
						claimId: "R1D",
						sources: ["https://example.org/paper%3Ffile%3D%2Fhome%2Fuser%2Fmain.tex%26token%3Dsk-LEAKSECRET123"],
					},
					{ claimId: "R1E", sources: ["https://user:pass@example.org/paper"] },
					{ claimId: "R1F", identifiers: ["10.1234/secret/main.tex"] },
					{ claimId: "R1G", identifiers: ["/home/user/project/main.tex"] },
					{ claimId: "R1H", query: "secret%5Cpath%5Cmain.tex" },
					{ claimId: "R1I", query: "This manuscript shows unpublished draft results" },
					{
						claimId: "R1MIX",
						query: "Authorization Bearer sk-LEAKSECRET123",
						identifiers: ["10.1103/PhysRevB.101.014001"],
						sources: ["https://example.org/paper"],
					},
				],
			};
			const previewResult = await previewReviewExt({
				projectRoot: root,
				action: "peer",
				payload,
				clock,
				web: port,
			});
			const preview = checked(previewResult);
			const report = preview.data.report as Row;
			const online = report.onlineVerification as Row[];
			assert.equal(online.length, 10);
			for (const entry of online) {
				assert.equal(entry.status, "uncovered");
				assert.equal(entry.found, false);
				assert.deepEqual(entry.evidenceRefs, []);
				assert.equal(entry.publicInputs, undefined);
			}
			assert.equal(port.calls.length, 0, "unsafe inputs must not reach the web port");
			const serialized = JSON.stringify(report);
			for (const forbidden of ["LEAKSECRET", "/home/user", "main.tex", "Authorization", "Bearer", "user:pass"]) {
				assert.equal(serialized.includes(forbidden), false, `report leaked ${forbidden}`);
			}
			assert.ok((report.uncovered as string[]).some((item) => item.includes("R1A:")));
			assert.ok((report.uncovered as string[]).some((item) => item.includes("R1MIX:")));
			assert.equal(report.advisory, true);
			assert.equal(report.acceptance, false);
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("peer onlineChecks fetch validation rejects missing, empty, mismatched, invalid, or oversized content", async () => {
	const root = makeRoot();
	try {
		await withRoot(root, async () => {
			const modes: ("missingData" | "emptyContent" | "mismatchUrl" | "invalidResult" | "tooLong")[] = [
				"missingData",
				"emptyContent",
				"mismatchUrl",
				"invalidResult",
				"tooLong",
			];
			for (const mode of modes) {
				const port = new MockWebPort();
				port.fetchMode = mode;
				const preview = checked(
					await previewReviewExt({
						projectRoot: root,
						action: "peer",
						payload: {
							phaseId: "01",
							mode: "referee",
							summary: `Fetch validation negative (${mode}).`,
							onlineChecks: [{ claimId: `FT-${mode}`, sources: ["https://example.org/paper"] }],
						},
						clock,
						web: port,
					}),
				);
				const report = preview.data.report as Row;
				const entry = (report.onlineVerification as Row[]).find((item) => item.claimId === `FT-${mode}`)!;
				assert.equal(entry.status, "uncovered", mode);
				assert.equal(entry.found, false, mode);
				assert.deepEqual(entry.evidenceRefs, [], mode);
				assert.match(String(entry.reason), /content|invalid|mismatch|url/i, mode);
				assert.equal(port.calls.filter((call) => call.method === "fetchUrl").length, 1, mode);
				assert.ok(
					(report.uncovered as string[]).some((item) => item.includes(`FT-${mode}:`)),
					mode,
				);
			}

			const okPort = new MockWebPort();
			const okPreview = checked(
				await previewReviewExt({
					projectRoot: root,
					action: "peer",
					payload: {
						phaseId: "01",
						mode: "referee",
						summary: "Fetch validation positive.",
						onlineChecks: [{ claimId: "FT-OK", sources: ["https://example.org/paper"] }],
					},
					clock,
					web: okPort,
				}),
			);
			const okEntry = ((okPreview.data.report as Row).onlineVerification as Row[]).find(
				(item) => item.claimId === "FT-OK",
			)!;
			assert.equal(okEntry.status, "verified");
			assert.equal(okEntry.found, true);
			assert.deepEqual(okEntry.evidenceRefs, ["https://example.org/paper"]);
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("peer onlineChecks clear stale uncovered strings and entries when retried successfully", async () => {
	const root = makeRoot();
	try {
		await withRoot(root, async () => {
			const doi1 = "10.1103/PhysRevB.101.014001";
			const doi2 = "10.1103/PhysRevB.102.014001";
			const payload: Row = {
				phaseId: "01",
				mode: "referee",
				summary: "Online retry report.",
				onlineChecks: [{ claimId: "C1", identifiers: [doi1] }, { identifiers: [doi2] }],
			};
			const offlinePort = new MockWebPort();
			offlinePort.failIdentifiers.add(doi1);
			offlinePort.failIdentifiers.add(doi2);
			const offlinePreview = checked(
				await previewReviewExt({ projectRoot: root, action: "peer", payload, clock, web: offlinePort }),
			);
			const offlineReport = offlinePreview.data.report as Row;
			const offlineEntries = offlineReport.onlineVerification as Row[];
			assert.equal(offlineEntries.length, 2);
			for (const entry of offlineEntries) assert.equal(entry.status, "uncovered");
			assert.ok(
				(offlineReport.uncovered as string[]).some((item) => item.includes("C1: online verification uncovered")),
			);
			assert.ok(
				(offlineReport.uncovered as string[]).some((item) =>
					item.includes("online-check-2: online verification uncovered"),
				),
			);
			checked(
				await applyWithRoot(root, () =>
					applyReviewExt({
						projectRoot: root,
						action: "peer",
						payload,
						confirm: {
							previewDigest: offlinePreview.previewDigest,
							baseStateHash: offlinePreview.baseStateHash,
						},
						actor: { kind: "user", source: "host" },
						clock,
						web: offlinePort,
					}),
				),
			);
			const storedOffline = JSON.parse(readFileSync(reportPathFor(root, "peer-referee.json"), "utf8")) as Row;
			assert.ok((storedOffline.uncovered as string[]).some((item) => item.includes("C1:")));

			const onlinePort = new MockWebPort();
			const onlinePreview = checked(
				await previewReviewExt({ projectRoot: root, action: "peer", payload, clock, web: onlinePort }),
			);
			const onlineReport = onlinePreview.data.report as Row;
			const onlineEntries = onlineReport.onlineVerification as Row[];
			assert.equal(onlineEntries.length, 2);
			for (const entry of onlineEntries) {
				assert.equal(entry.status, "verified");
				assert.equal(entry.found, true);
			}
			assert.equal(
				(onlineReport.uncovered as string[]).some((item) => item.includes("online verification uncovered")),
				false,
				"stale uncovered strings must be cleared on successful retry",
			);
			checked(
				await applyWithRoot(root, () =>
					applyReviewExt({
						projectRoot: root,
						action: "peer",
						payload,
						confirm: {
							previewDigest: onlinePreview.previewDigest,
							baseStateHash: onlinePreview.baseStateHash,
						},
						actor: { kind: "user", source: "host" },
						clock,
						web: onlinePort,
					}),
				),
			);
			const storedOnline = JSON.parse(readFileSync(reportPathFor(root, "peer-referee.json"), "utf8")) as Row;
			assert.equal(
				(storedOnline.uncovered as string[]).some((item) => item.includes("online verification uncovered")),
				false,
			);
			const storedEntries = storedOnline.onlineVerification as Row[];
			assert.equal(storedEntries.length, 2);
			for (const entry of storedEntries) assert.equal(entry.status, "verified");
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("peer preview without web and apply with web share a stable digest while writing actual online results", async () => {
	const rootWeb = makeRoot();
	try {
		await withRoot(rootWeb, async () => {
			const payload: Row = {
				phaseId: "01",
				mode: "referee",
				summary: "Online timing stability report.",
				onlineChecks: [
					{ claimId: "T1", identifiers: ["10.1103/PhysRevB.101.014001"] },
					{ claimId: "T2", query: "two dimensional Ising critical exponent" },
				],
			};
			const previewNoWeb = checked(
				previewReviewExt({
					projectRoot: rootWeb,
					action: "peer",
					payload,
					clock,
				}),
			);
			const digestD = previewNoWeb.previewDigest;
			const baseHash = previewNoWeb.baseStateHash;
			const previewReportNoWeb = previewNoWeb.data.report as Row;
			const noWebOnline = previewReportNoWeb.onlineVerification as Row[];
			assert.equal(noWebOnline.length, 2);
			for (const entry of noWebOnline) {
				assert.equal(entry.status, "uncovered");
				assert.equal(entry.found, false);
			}

			const webPort = new MockWebPort();
			const previewWithWebResult = await previewReviewExt({
				projectRoot: rootWeb,
				action: "peer",
				payload,
				clock,
				web: webPort,
			});
			const previewWithWeb = checked(previewWithWebResult);
			assert.equal(previewWithWeb.previewDigest, digestD, "preview digest must ignore online result differences");
			assert.equal(previewWithWeb.baseStateHash, baseHash);
			const verifiedOnline = (previewWithWeb.data.report as Row).onlineVerification as Row[];
			assert.equal(verifiedOnline.length, 2);
			for (const entry of verifiedOnline) {
				assert.equal(entry.status, "verified");
				assert.equal(entry.found, true);
			}

			// Apply uses the digest from the no-web preview but injects the web port.
			const applyWebPort = new MockWebPort();
			const applied = checked(
				await applyWithRoot(rootWeb, () =>
					applyReviewExt({
						projectRoot: rootWeb,
						action: "peer",
						payload,
						confirm: { previewDigest: digestD, baseStateHash: baseHash },
						actor: { kind: "user", source: "host" },
						clock,
						web: applyWebPort,
					}),
				),
			) as unknown as Row;
			assert.equal(applied.advisory, true);
			assert.equal(applied.acceptance, false);
			assert.ok(applyWebPort.calls.length > 0);
			const stored = JSON.parse(readFileSync(reportPathFor(rootWeb, "peer-referee.json"), "utf8")) as Row;
			const storedOnline = stored.onlineVerification as Row[];
			assert.equal(storedOnline.length, 2);
			for (const entry of storedOnline) {
				assert.equal(entry.status, "verified");
				assert.equal(entry.found, true);
			}
			const reread = checked(
				previewReviewExt({
					projectRoot: rootWeb,
					action: "peer",
					payload,
					clock,
				}),
			);
			assert.equal((reread.data.existing as Row).exists, true, "stored reportHash must verify on readback");
		});
	} finally {
		rmSync(rootWeb, { recursive: true, force: true });
	}

	const rootNoWeb = makeRoot();
	try {
		await withRoot(rootNoWeb, async () => {
			const payload: Row = {
				phaseId: "01",
				mode: "referee",
				summary: "Online no-web apply report.",
				onlineChecks: [{ claimId: "N1", identifiers: ["10.1103/PhysRevB.103.014001"] }],
			};
			const preview = checked(previewReviewExt({ projectRoot: rootNoWeb, action: "peer", payload, clock }));
			const applied = checked(
				await applyWithRoot(rootNoWeb, () =>
					applyReviewExt({
						projectRoot: rootNoWeb,
						action: "peer",
						payload,
						confirm: { previewDigest: preview.previewDigest, baseStateHash: preview.baseStateHash },
						actor: { kind: "user", source: "host" },
						clock,
					}),
				),
			) as unknown as Row;
			assert.equal(applied.advisory, true);
			assert.equal(applied.acceptance, false);
			const stored = JSON.parse(readFileSync(reportPathFor(rootNoWeb, "peer-referee.json"), "utf8")) as Row;
			const storedOnline = stored.onlineVerification as Row[];
			assert.equal(storedOnline.length, 1);
			assert.equal(storedOnline[0]!.status, "uncovered");
			assert.equal(storedOnline[0]!.found, false);
			assert.match(String(storedOnline[0]!.reason), /unavailable|offline/);
			assert.ok((stored.uncovered as string[]).some((item) => item.includes("N1:")));
			const reread = checked(previewReviewExt({ projectRoot: rootNoWeb, action: "peer", payload, clock }));
			assert.equal((reread.data.existing as Row).exists, true, "stored uncovered reportHash must verify");
		});
	} finally {
		rmSync(rootNoWeb, { recursive: true, force: true });
	}
});
