import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { type AuditResult, runAudit } from "../src/engine/audit/index.ts";
import { auditComputationArtifacts } from "../src/engine/computation/artifacts.ts";
import { WorkflowOperationError, type WorkflowResult } from "../src/engine/contracts/ports.ts";
import { withReadRoots } from "../src/engine/files.ts";
import { loadWorkflowConfig, type ResolvedWorkflowConfig } from "../src/host/config.ts";
import { validateReadToolInput } from "../src/host/contract.ts";
import { runAuditOp } from "../src/host/ops/audit.ts";

const timestamp = "2026-12-29T10:00:00.000Z";
const clock = { now: () => timestamp };

function sha256(content: Buffer | string): string {
	return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function write(root: string, file: string, content: string | Buffer): void {
	const path = join(root, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function snapshot(root: string) {
	const rows: unknown[] = [];
	const walk = (absolute: string, rel: string): void => {
		const stats = lstatSync(absolute);
		if (stats.isSymbolicLink()) {
			rows.push([rel, "symlink"]);
			return;
		}
		if (stats.isDirectory()) {
			rows.push([rel, "dir"]);
			for (const name of readdirSync(absolute).sort()) {
				walk(join(absolute, name), rel === "." ? name : `${rel}/${name}`);
			}
			return;
		}
		rows.push([rel, "file", stats.size, sha256(readFileSync(absolute))]);
	};
	walk(root, ".");
	return rows;
}

interface AuditFixture {
	readonly root: string;
	readonly workspace: string;
	readonly project: string;
	readonly compute: string;
	readonly agentDir: string;
	readonly config: ResolvedWorkflowConfig;
	hostAudit(payload: Record<string, unknown>): Promise<WorkflowResult<unknown>>;
	engineAudit(payload: Record<string, unknown>, computeDirRoot?: string): AuditResult;
}

function createFixture(t: TestContext): AuditFixture {
	const root = mkdtempSync(join(tmpdir(), "stage3-computation-audit-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace");
	const project = join(workspace, "project");
	const compute = join(workspace, "compute");
	const agentDir = join(root, "agent");
	for (const dir of [workspace, project, compute, agentDir]) mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(agentDir, "workflow.json"),
		JSON.stringify({
			schemaVersion: 3,
			projectRoot: project,
			computeDirs: [{ id: "local", path: compute }],
		}),
	);
	const loaded = loadWorkflowConfig(agentDir, workspace);
	if (!loaded.ok) assert.fail(loaded.message);
	const config = loaded.value;
	const ctx = { agentDir, workspace, sessionId: "stage3-computation-audit", local: true };
	return {
		root,
		workspace,
		project,
		compute,
		agentDir,
		config,
		hostAudit(payload) {
			return withReadRoots([project, compute], () =>
				runAuditOp({
					config,
					clock,
					ctx,
					payload,
				}),
			);
		},
		engineAudit(payload, computeDirRoot) {
			return withReadRoots([project, compute], () =>
				runAudit({
					projectRoot: project,
					payload,
					...(computeDirRoot !== undefined ? { computeDirRoot } : {}),
				}),
			);
		},
	};
}

function okData(result: WorkflowResult<unknown>): Record<string, any> {
	assert.equal(result.ok, true, JSON.stringify(result).slice(0, 1000));
	return result.data as Record<string, any>;
}

function errorResult(result: WorkflowResult<unknown>): { readonly code: string; readonly message: string } {
	assert.equal(result.ok, false, "expected fail-closed result");
	if (result.ok) throw new Error("expected failure");
	return result.error;
}

function expectEngineError(run: () => unknown, code: string): WorkflowOperationError {
	let caught: unknown;
	try {
		run();
	} catch (error) {
		caught = error;
	}
	assert.ok(caught instanceof WorkflowOperationError, `expected WorkflowOperationError, got ${String(caught)}`);
	assert.equal(caught.code, code, caught.message);
	return caught;
}

test("computation audit host route: 5/5 claimed progress with 1 complete slot is advisory read-only and incomplete", async (t) => {
	const f = createFixture(t);
	write(f.compute, "out/result.dat", "one-result");
	write(f.compute, "logs/run.log", "progress 5/5\n");
	const expected = [
		{ slot: "slot-1", path: "out/result.dat", label: "result 1" },
		{ slot: "slot-2", path: "out/result-2.dat" },
		{ slot: "slot-3", path: "out/result-3.dat" },
		{ slot: "slot-4", path: "out/result-4.dat" },
		{ slot: "slot-5", path: "out/result-5.dat" },
	];
	const payload = {
		kind: "computation",
		computeDir: "local",
		expected,
		observedPaths: ["out/result.dat"],
		reportedLogs: [{ path: "logs/run.log", reportedCompleted: 5, reportedTotal: 5 }],
	};
	const beforeCompute = snapshot(f.compute);
	const beforeProject = snapshot(f.project);
	const data = okData(await f.hostAudit(payload));
	assert.equal(data.schemaVersion, "pg-computation-audit-1");
	assert.equal(data.kind, "computation");
	assert.equal(data.factsOnly, true);
	assert.equal(data.advisory, true);
	assert.equal(data.readOnly, true);
	assert.equal(data.acceptanceJudged, false);
	assert.equal(data.scientificCorrectnessJudged, false);
	assert.equal(data.compileStatus, "BLOCKED");
	assert.equal(data.visualStatus, "BLOCKED");
	assert.equal(data.liveStatus, "BLOCKED");
	assert.equal(data.blocked.compile, "BLOCKED");
	assert.equal(data.blocked.visual, "BLOCKED");
	assert.equal(data.blocked.live, "BLOCKED");
	assert.equal(data.complete, false);
	assert.equal(data.ok, false);
	assert.equal(data.status, "incomplete");
	assert.equal(data.totalSlots, 5);
	assert.equal(data.completedSlots, 1);
	assert.equal(data.missingSlots, 4);
	assert.equal(data.slots[0].status, "complete");
	assert.equal(data.slots[1].status, "missing");
	assert.equal(data.rootReal, realpathSync(f.compute));
	assert.equal(data.computeDir, "local");
	assert.equal(data.reportedLogs.claimsMatchActual, false);
	assert.ok(data.warnings.some((warning: string) => /does not match verified slots 1\/5/.test(warning)));
	assert.ok(data.findings.some((finding: Record<string, unknown>) => finding.code === "COMPUTATION_SLOT_MISSING"));
	assert.ok(data.uncovered.some((item: string) => /facts only|scientific correctness and acceptance/i.test(item)));
	assert.deepEqual(snapshot(f.compute), beforeCompute);
	assert.deepEqual(snapshot(f.project), beforeProject);

	// Engine direct API with host-authorized computeDirRoot produces the same facts.
	const direct = f.engineAudit(payload, f.compute);
	assert.equal(direct.kind, "computation");
	assert.equal(direct.complete, false);
	assert.equal(direct.completedSlots, 1);

	// 1/1 complete stays distinct from the 5/5 claim and is complete only with matching facts.
	const complete = okData(
		await f.hostAudit({
			kind: "computation",
			computeDir: "local",
			expected: [{ slot: "slot-1", path: "out/result.dat" }],
			observedPaths: ["out/result.dat"],
		}),
	);
	assert.equal(complete.complete, true);
	assert.equal(complete.ok, true);
	assert.equal(complete.status, "complete");
	assert.equal(complete.completedSlots, 1);
	assert.equal(complete.totalSlots, 1);
	assert.equal(complete.findings.length, 0);
	assert.deepEqual(snapshot(f.compute), beforeCompute);
	assert.deepEqual(snapshot(f.project), beforeProject);
});

test("computation audit host route: 1/1 verified slot with a 5/5 numeric claim is ok:false and engine report carries mismatch finding", async (t) => {
	const f = createFixture(t);
	write(f.compute, "out/result.dat", "one-result");
	write(f.compute, "logs/run.log", "progress 5/5\n");
	const expected = [{ slot: "slot-1", path: "out/result.dat", label: "result 1" }];
	const reportedLogs = [{ path: "logs/run.log", label: "run log", reportedCompleted: 5, reportedTotal: 5 }];
	const payload = {
		kind: "computation",
		computeDir: "local",
		expected,
		observedPaths: ["out/result.dat"],
		reportedLogs,
	};
	const beforeCompute = snapshot(f.compute);
	const beforeProject = snapshot(f.project);
	const data = okData(await f.hostAudit(payload));
	assert.equal(data.complete, false);
	assert.equal(data.ok, false);
	assert.notEqual(data.status, "complete");
	assert.equal(data.status, "incomplete");
	assert.equal(data.partial, false);
	assert.equal(data.completedSlots, 1);
	assert.equal(data.totalSlots, 1);
	assert.equal(data.reportedLogs.claimsMatchActual, false);
	assert.ok(data.warnings.some((warning: string) => /does not match verified slots 1\/1/.test(warning)));
	assert.equal(
		/all\s+(?:done|complete|completed)|5\/5\s+(?:success|succeeded|complete|completed|passed)/i.test(
			JSON.stringify(data),
		),
		false,
	);
	// Engine direct API exposes the mismatch finding and warning.
	const direct = okData(
		withReadRoots([f.compute], () =>
			auditComputationArtifacts({
				rootReal: f.compute,
				expected,
				observedPaths: ["out/result.dat"],
				reportedLogs,
			}),
		),
	);
	assert.equal(direct.complete, false);
	assert.equal(direct.status, "incomplete");
	assert.equal(direct.reportedLogs.claimsMatchActual, false);
	assert.ok(
		direct.findings.some(
			(finding: Record<string, unknown>) =>
				finding.code === "COMPUTATION_REPORTED_MISMATCH" && finding.locator === "logs/run.log",
		),
		JSON.stringify(direct.findings),
	);
	assert.ok(direct.warnings.some((warning: string) => /does not match verified slots 1\/1/.test(warning)));
	assert.deepEqual(snapshot(f.compute), beforeCompute);
	assert.deepEqual(snapshot(f.project), beforeProject);
});

test("computation audit host route: independent seeds count separately; duplicate relations and overlaps do not inflate", async (t) => {
	const f = createFixture(t);
	write(f.compute, "runs/a.bin", "same-output");
	write(f.compute, "runs/b.bin", "same-output");
	write(f.compute, "runs/c.bin", "other-output");
	const sameSha = sha256("same-output");
	const otherSha = sha256("other-output");
	const payload = {
		kind: "computation",
		computeDir: "local",
		expected: [
			{ slot: "s1", path: "runs/a.bin", sha256: sameSha, bytes: 11 },
			{ slot: "s2", path: "runs/b.bin", sha256: sameSha, bytes: 11 },
		],
		observedPaths: ["runs/a.bin", "runs/b.bin", "runs/c.bin"],
		samples: [
			{ sampleId: "s1", seed: 101, repeat: 1, relation: "independent", path: "runs/a.bin", sha256: sameSha },
			{ sampleId: "s2", seed: 202, repeat: 1, relation: "random-repeat", path: "runs/b.bin", sha256: sameSha },
			{ sampleId: "s1", seed: 101, repeat: 1, relation: "retry", path: "runs/a.bin", sha256: sameSha },
			{ sampleId: "s2", seed: 202, repeat: 1, relation: "copy", path: "runs/b.bin", sha256: sameSha },
		],
		declaredOutputColumns: ["energy"],
		overlaps: [
			{ task: "T1", path: "runs/a.bin", start: 0, end: 10, columns: ["energy"] },
			{ task: "T1", path: "runs/b.bin", start: 5, end: 15, columns: ["energy"] },
		],
	};
	const beforeCompute = snapshot(f.compute);
	const beforeProject = snapshot(f.project);
	const data = okData(await f.hostAudit(payload));
	assert.equal(data.complete, true);
	assert.equal(data.completedSlots, 2);
	assert.equal(data.observed.totalFiles, 3);
	assert.equal(data.observed.duplicateGroupCount, 1);
	assert.deepEqual(data.observed.duplicateGroups[0].paths, ["runs/a.bin", "runs/b.bin"]);
	const dupGroup = data.observed.groups.find((group: Record<string, unknown>) => group.duplicate === true);
	assert.ok(dupGroup);
	assert.equal(dupGroup.count, 2);
	assert.equal(data.samples.independentSamples, 2);
	const shared = data.samples.independentByOutput.find((group: Record<string, unknown>) => group.sha256 === sameSha);
	assert.ok(shared);
	assert.equal(shared.independentSamples, 2);
	assert.deepEqual(shared.independentKeys, ["seed:101", "seed:202"]);
	const retryEntry = data.samples.entries.find((entry: Record<string, unknown>) => entry.relation === "retry");
	assert.ok(retryEntry);
	assert.equal(retryEntry.countedIndependent, false);
	assert.equal(retryEntry.duplicate, true);
	const copyEntry = data.samples.entries.find((entry: Record<string, unknown>) => entry.relation === "copy");
	assert.ok(copyEntry);
	assert.equal(copyEntry.countedIndependent, false);
	assert.equal(copyEntry.duplicate, true);
	const independentEntry = data.samples.entries.find(
		(entry: Record<string, unknown>) => entry.relation === "independent",
	);
	assert.ok(independentEntry);
	assert.equal(independentEntry.countedIndependent, true);
	assert.equal(independentEntry.duplicate, false);
	const other = data.samples.entries.find((entry: Record<string, unknown>) => entry.sha256 === otherSha);
	assert.equal(other, undefined);
	assert.equal(data.overlaps.doubleCounted, true);
	assert.equal(data.overlaps.totalRawUnits, 20);
	assert.equal(data.overlaps.totalMergedUnits, 15);
	assert.equal(data.overlaps.totalCompletedUnits, 15);
	assert.equal(data.overlaps.totalDoubleCountedUnits, 5);
	const task = data.overlaps.tasks.find((item: Record<string, unknown>) => item.task === "T1");
	assert.equal(task.mergedSegments, 1);
	assert.equal(task.completedUnits, 15);
	assert.deepEqual(snapshot(f.compute), beforeCompute);
	assert.deepEqual(snapshot(f.project), beforeProject);
});

test("computation audit host route: symlinks and out-of-root paths are rejected fail-closed", async (t) => {
	const f = createFixture(t);
	write(f.compute, "out/a.txt", "safe");
	write(f.workspace, "outside.txt", "OUTSIDE-SECRET");
	const outside = join(f.workspace, "outside.txt");
	symlinkSync(outside, join(f.compute, "out", "link.txt"));
	const beforeCompute = snapshot(f.compute);
	const beforeProject = snapshot(f.project);

	const symlinkResult = await f.hostAudit({
		kind: "computation",
		computeDir: "local",
		expected: [
			{ slot: "link", path: "out/link.txt" },
			{ slot: "a", path: "out/a.txt" },
		],
		observedPaths: ["out/a.txt"],
	});
	const symlinkData = okData(symlinkResult);
	assert.equal(symlinkData.complete, false);
	assert.equal(symlinkData.slots[0].status === "complete", false);
	assert.ok(
		["missing", "partial", "mismatch", "unreadable", "rejected", "conflict"].includes(symlinkData.slots[0].status),
	);
	assert.equal(JSON.stringify(symlinkData).includes("OUTSIDE-SECRET"), false);
	assert.ok(
		symlinkData.findings.some((finding: Record<string, unknown>) =>
			/^COMPUTATION_(SLOT|OBSERVED)_/.test(String(finding.code)),
		),
	);
	assert.deepEqual(snapshot(f.compute), beforeCompute);
	assert.deepEqual(snapshot(f.project), beforeProject);

	for (const badPayload of [
		{ kind: "computation", computeDir: "local", expected: [{ slot: "bad", path: "../outside.txt" }] },
		{ kind: "computation", computeDir: "local", expected: [{ slot: "bad", path: "/etc/passwd" }] },
		{
			kind: "computation",
			computeDir: "local",
			expected: [{ slot: "a", path: "out/a.txt" }],
			observedPaths: ["../outside.txt"],
		},
	] as const) {
		const failed = errorResult(await f.hostAudit(badPayload));
		assert.match(failed.code, /PATH_DENIED|INVALID_INPUT/);
		assert.equal(JSON.stringify(failed).includes("OUTSIDE-SECRET"), false);
	}
	assert.deepEqual(snapshot(f.compute), beforeCompute);
	assert.deepEqual(snapshot(f.project), beforeProject);
});

test("computation audit: missing/unauthorized computeDir and engine without authorized root fail closed", async (t) => {
	const f = createFixture(t);
	write(f.compute, "out/a.txt", "safe");
	const beforeCompute = snapshot(f.compute);
	const beforeProject = snapshot(f.project);
	const validExpected = [{ slot: "a", path: "out/a.txt" }];

	const missingId = errorResult(await f.hostAudit({ kind: "computation", expected: validExpected }));
	assert.equal(missingId.code, "INVALID_INPUT");
	assert.match(missingId.message, /computeDir id is required/i);
	const unauthorized = errorResult(
		await f.hostAudit({ kind: "computation", computeDir: "other", expected: validExpected }),
	);
	assert.equal(unauthorized.code, "PATH_DENIED");
	assert.match(unauthorized.message, /not authorized/i);
	for (const computeDir of ["../escape", "./local", "local/sub", f.compute, `${f.compute}/out`] as const) {
		const denied = errorResult(await f.hostAudit({ kind: "computation", computeDir, expected: validExpected }));
		assert.equal(denied.code, "PATH_DENIED", computeDir);
		assert.match(denied.message, /configured id, not a path|not authorized/i);
	}

	// Engine never trusts payload.computeDir as a path and requires host-authorized computeDirRoot.
	const noRoot = expectEngineError(
		() => f.engineAudit({ kind: "computation", computeDir: "local", expected: validExpected }),
		"INVALID_INPUT",
	);
	assert.match(noRoot.message, /computeDirRoot/i);
	const missingPayloadId = expectEngineError(
		() => f.engineAudit({ kind: "computation", expected: validExpected }, f.compute),
		"INVALID_INPUT",
	);
	assert.match(missingPayloadId.message, /computeDir/i);
	const rawPathPayload = expectEngineError(
		() => f.engineAudit({ kind: "computation", computeDir: "../escape", expected: validExpected }, f.compute),
		"PATH_DENIED",
	);
	assert.match(rawPathPayload.message, /configured id, not a raw path|configured id, not a path/i);
	const relativeRoot = expectEngineError(
		() => f.engineAudit({ kind: "computation", computeDir: "local", expected: validExpected }, "compute"),
		"INVALID_INPUT",
	);
	assert.match(relativeRoot.message, /absolute computeDirRoot/i);

	// Closed read contract accepts computation payload keys and rejects raw root/unknown fields.
	const accepted = validateReadToolInput({
		op: "audit",
		payload: {
			kind: "computation",
			computeDir: "local",
			expected: validExpected,
			observedPaths: ["out/a.txt"],
			samples: [],
			overlaps: [],
			limits: { maxFiles: 8 },
			declaredOutputColumns: ["energy"],
			reportedLogs: [],
		},
	});
	assert.equal(accepted.ok, true, accepted.ok ? "" : accepted.message);
	const inspectAccepted = validateReadToolInput({
		op: "inspect",
		payload: {
			target: "connectors",
			connector: "ssh",
			action: "read",
			alias: "lab",
			remotePath: "out/a.txt",
			maxOutputBytes: 1024,
		},
	});
	assert.equal(inspectAccepted.ok, true, inspectAccepted.ok ? "" : inspectAccepted.message);
	for (const payload of [
		{ kind: "computation", computeDir: "local", expected: validExpected, root: f.compute },
		{ kind: "computation", expected: validExpected },
		{ kind: "computation", computeDir: "local", observedPaths: "out/a.txt" },
		{ kind: "computation", computeDir: "local", samples: "bad" },
	] as const) {
		const rejected = validateReadToolInput({ op: "audit", payload });
		assert.equal(rejected.ok, false, JSON.stringify(payload));
		assert.equal(rejected.ok ? "" : rejected.code, "INVALID_INPUT");
	}
	for (const payload of [
		{ target: "connectors", connector: "ssh", action: "read", remotePath: 5 },
		{ target: "connectors", connector: "ssh", action: "read", maxOutputBytes: 0 },
		{ target: "connectors", connector: "ssh", action: "read", maxOutputBytes: 16_777_217 },
	] as const) {
		const rejected = validateReadToolInput({ op: "inspect", payload });
		assert.equal(rejected.ok, false, JSON.stringify(payload));
		assert.equal(rejected.ok ? "" : rejected.code, "INVALID_INPUT");
	}
	assert.deepEqual(snapshot(f.compute), beforeCompute);
	assert.deepEqual(snapshot(f.project), beforeProject);
	assert.equal(existsSync(join(f.compute, ".logic-memory-backups")), false);
});
