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
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { applyCodeLog, previewCodeLog, readCodeLogState } from "../src/engine/code/execute.ts";
import {
	applyLogicMemoryBackup,
	applyLogicMemoryProduct,
	applyLogicMemoryRestore,
	inspectLogicMemoryProduct,
	previewLogicMemoryBackup,
	previewLogicMemoryProduct,
	previewLogicMemoryRestore,
} from "../src/engine/code/logic-memory.ts";
import { auditComputationArtifacts } from "../src/engine/computation/artifacts.ts";
import {
	applyLogicMemoryUpdate,
	hashLogicMemoryContent,
	LOGIC_MEMORY_BACKUP_DIR,
	LOGIC_MEMORY_FILENAME,
	previewLogicMemoryUpdate,
	readLogicMemory,
	scanLogicMemoryFacts,
} from "../src/engine/computation/logic-memory.ts";
import type { HostProcessPort, ValidatedProcessInvocation } from "../src/engine/contracts/connectors.ts";
import { withReadRoots, withWriteAccess } from "../src/engine/files.ts";
import { computeDigest } from "../src/engine/state/owner.ts";
import { sha256Hex } from "../src/engine/storage/index.ts";
import { seedProject } from "./fixture.ts";

function sha256(content: Buffer | string): string {
	return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function write(root: string, file: string, content: string | Buffer): void {
	const path = join(root, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function writeContext(projectRoot: string, id = "stage3-computation") {
	return {
		projectRoot,
		sessionId: id,
		toolCallId: id,
		digest: `sha256:${sha256Hex(id)}`,
		assertActive() {},
		unchanged: () => true,
	};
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

function makeRoot(t: test.TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "stage3-computation-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

type AuditResult =
	| { readonly ok: true; readonly data: Record<string, any> }
	| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

function auditOk(result: unknown): Record<string, any> {
	assert.equal((result as AuditResult).ok, true, JSON.stringify(result));
	return (result as { ok: true; data: Record<string, any> }).data;
}

function auditFailed(result: unknown): { readonly code: string; readonly message: string } {
	assert.equal((result as AuditResult).ok, false, "expected audit to fail closed");
	return (result as { ok: false; error: { code: string; message: string } }).error;
}

test("computation audit: 5/5 reported log with 1 complete + 4 missing slots is not complete", async (t) => {
	const root = makeRoot(t);
	write(root, "out/result.dat", "one-result");
	write(root, "logs/run.log", "progress 5/5\n");
	const report = await withReadRoots([root], () =>
		auditComputationArtifacts({
			rootReal: root,
			expected: [
				{ slot: "slot-1", path: "out/result.dat", label: "result 1" },
				{ slot: "slot-2", path: "out/result-2.dat" },
				{ slot: "slot-3", path: "out/result-3.dat" },
				{ slot: "slot-4", path: "out/result-4.dat" },
				{ slot: "slot-5", path: "out/result-5.dat" },
			],
			observedPaths: ["out/result.dat"],
			reportedLogs: [{ path: "logs/run.log", reportedCompleted: 5, reportedTotal: 5 }],
		}),
	);
	const data = auditOk(report);
	assert.equal(data.schemaVersion, "pg-computation-audit-1");
	assert.equal(data.factsOnly, true);
	assert.equal(data.advisory, true);
	assert.equal(data.acceptanceJudged, false);
	assert.equal(data.scientificCorrectnessJudged, false);
	assert.equal(data.complete, false);
	assert.equal(data.status, "incomplete");
	assert.equal(data.totalSlots, 5);
	assert.equal(data.completedSlots, 1);
	assert.equal(data.missingSlots, 4);
	assert.equal(data.slots[0].status, "complete");
	assert.equal(data.slots[1].status, "missing");
	assert.equal(data.reportedLogs.claimsMatchActual, false);
	assert.ok(data.warnings.some((warning: string) => /does not match verified slots 1\/5/.test(warning)));
});

test("computation audit: independent seeds with identical sha are counted twice; same seed replay is duplicate; duplicates/overlap do not inflate", async (t) => {
	const root = makeRoot(t);
	write(root, "runs/a.bin", "same-output");
	write(root, "runs/b.bin", "same-output");
	write(root, "runs/c.bin", "other-output");
	const sameSha = sha256("same-output");
	const report = await withReadRoots([root], () =>
		auditComputationArtifacts({
			rootReal: root,
			expected: [
				{ slot: "s1", path: "runs/a.bin", sha256: sameSha, bytes: 11 },
				{ slot: "s2", path: "runs/b.bin", sha256: sameSha, bytes: 11 },
			],
			observedPaths: ["runs/a.bin", "runs/b.bin", "runs/c.bin"],
			samples: [
				{ sampleId: "s1", seed: 101, repeat: 1, relation: "independent", path: "runs/a.bin", sha256: sameSha },
				{ sampleId: "s2", seed: 202, repeat: 1, relation: "random-repeat", path: "runs/b.bin", sha256: sameSha },
				{ sampleId: "s1", seed: 101, repeat: 1, relation: "retry", path: "runs/a.bin", sha256: sameSha },
				{
					sampleId: "s3",
					seed: 303,
					repeat: 1,
					relation: "mystery-relation",
					path: "runs/c.bin",
					sha256: sha256("other-output"),
				},
			],
			declaredOutputColumns: ["energy"],
			overlaps: [
				{ task: "T1", path: "runs/a.bin", start: 0, end: 10, columns: ["energy"] },
				{ task: "T1", path: "runs/b.bin", start: 5, end: 15, columns: ["energy", "pressure"] },
				{ task: "T2", path: "runs/c.bin", start: 0, end: 2, columns: ["energy"] },
				{ task: "T2", path: "runs/c.bin", start: 3, end: 5, columns: ["energy"] },
			],
		}),
	);
	const data = auditOk(report);
	assert.equal(data.complete, true);
	assert.equal(data.completedSlots, 2);
	assert.equal(data.observed.totalFiles, 3);
	assert.equal(data.observed.uniqueGroups, 2);
	assert.equal(data.observed.uniqueFiles, 2);
	assert.equal(data.observed.duplicateGroupCount, 1);
	assert.equal(data.observed.duplicateGroups.length, 1);
	assert.deepEqual(data.observed.duplicateGroups[0].paths, ["runs/a.bin", "runs/b.bin"]);
	const dupGroup = data.observed.groups.find((group: any) => group.duplicate);
	assert.equal(dupGroup.count, 2);
	assert.deepEqual(dupGroup.paths, ["runs/a.bin", "runs/b.bin"]);
	// two independent samples with different seeds/sampleIds keep identical output sha as two samples
	assert.equal(data.samples.independentSamples, 2);
	assert.equal(data.samples.duplicateEntries, 2);
	assert.equal(data.samples.retryEntries, 1);
	assert.ok(data.samples.unknownRelations.includes("mystery-relation"));
	assert.ok(
		data.warnings.some((warning: string) => /unknown sample relation preserved: mystery-relation/.test(warning)),
	);
	const shared = data.samples.independentByOutput.find((group: any) => group.sha256 === sameSha);
	assert.ok(shared);
	assert.equal(shared.independentSamples, 2);
	assert.deepEqual(shared.independentKeys, ["seed:101", "seed:202"]);
	const mystery = data.samples.entries.find((entry: any) => entry.relation === "mystery-relation");
	assert.ok(mystery);
	assert.equal(mystery.relation, "mystery-relation");
	assert.equal(mystery.countedIndependent, false);
	// overlaps: [0,10]+[5,15] merge to [0,15] = 15 units, double count 5 units does not raise completion
	const t1 = data.overlaps.tasks.find((task: any) => task.task === "T1");
	assert.equal(t1.rawSegments, 2);
	assert.equal(t1.mergedSegments, 1);
	assert.equal(t1.rawUnits, 20);
	assert.equal(t1.mergedUnits, 15);
	assert.equal(t1.completedUnits, 15);
	assert.equal(t1.doubleCountedUnits, 5);
	const t2 = data.overlaps.tasks.find((task: any) => task.task === "T2");
	assert.equal(t2.mergedSegments, 2);
	assert.equal(t2.doubleCountedUnits, 0);
	assert.equal(data.overlaps.totalRawUnits, 24);
	assert.equal(data.overlaps.totalMergedUnits, 19);
	assert.equal(data.overlaps.totalCompletedUnits, 19);
	assert.equal(data.overlaps.totalDoubleCountedUnits, 5);
	assert.equal(data.overlaps.doubleCounted, true);
	assert.deepEqual(t1.unknownColumns, ["pressure"]);
	assert.equal(data.outputColumns.status, "partial");
	assert.deepEqual(data.outputColumns.unknown, ["pressure"]);
});

test("computation audit: same seed without sampleId keeps one independent sample and marks replay duplicate", async (t) => {
	const root = makeRoot(t);
	write(root, "runs/a.bin", "same");
	const report = await withReadRoots([root], () =>
		auditComputationArtifacts({
			rootReal: root,
			expected: [{ slot: "s", path: "runs/a.bin" }],
			observedPaths: ["runs/a.bin"],
			samples: [
				{ seed: 7, repeat: 1, path: "runs/a.bin" },
				{ seed: 7, repeat: 1, relation: "copy", path: "runs/a.bin" },
			],
		}),
	);
	const data = auditOk(report);
	assert.equal(data.samples.independentSamples, 1);
	assert.equal(data.samples.duplicateEntries, 1);
	assert.equal(data.samples.groups[0].independent, true);
	assert.equal(data.samples.groups[0].entries, 2);
	assert.equal(data.samples.groups[0].duplicateEntries, 1);
	// undeclared output columns stay unknown
	assert.equal(data.outputColumns.status, "unknown");
	assert.deepEqual(data.outputColumns.unknown, []);
});

test("computation audit: rejects traversal, absolute, control/NUL paths and symlinks", async (t) => {
	const root = makeRoot(t);
	write(root, "out/a.txt", "a");
	const outside = join(root, "outside.txt");
	writeFileSync(outside, "outside");
	symlinkSync(outside, join(root, "out", "link.txt"));
	await withReadRoots([root], () => {
		const traversal = auditComputationArtifacts({
			rootReal: root,
			expected: [{ slot: "s", path: "../outside.txt" }],
		});
		assert.equal(auditFailed(traversal).code, "PATH_DENIED");
		const absolute = auditComputationArtifacts({
			rootReal: root,
			expected: [{ slot: "s", path: "/etc/passwd" }],
		});
		assert.equal(auditFailed(absolute).code, "PATH_DENIED");
		const control = auditComputationArtifacts({
			rootReal: root,
			expected: [{ slot: "s", path: "out/a\n.txt" }],
		});
		assert.equal(auditFailed(control).code, "PATH_DENIED");
		const nul = auditComputationArtifacts({
			rootReal: root,
			expected: [{ slot: "s", path: "out/a\u0000.txt" }],
		});
		assert.equal(auditFailed(nul).code, "PATH_DENIED");
		const symlinkExpected = auditComputationArtifacts({
			rootReal: root,
			expected: [{ slot: "link", path: "out/link.txt" }],
			observedPaths: ["out/a.txt"],
		});
		const symlinkData = symlinkExpected as AuditResult;
		if (symlinkData.ok) {
			assert.equal(symlinkData.data.complete, false);
			assert.ok(
				symlinkData.data.observed.rejectedCount > 0 ||
					symlinkData.data.slots[0].status === "unreadable" ||
					symlinkData.data.slots[0].status === "rejected",
			);
		} else {
			assert.ok(["PATH_DENIED", "IO_FAILED"].includes(symlinkData.error.code));
		}
		// scanned symlink is never followed and is recorded as rejected
		const scanned = auditComputationArtifacts({
			rootReal: root,
			expected: [{ slot: "a", path: "out/a.txt" }],
		});
		const scannedData = auditOk(scanned);
		assert.equal(scannedData.complete, false);
		assert.ok(scannedData.observed.rejectedCount > 0);
		assert.ok(scannedData.observed.files.every((file: any) => file.path !== "out/link.txt"));
	});
});

test("computation audit: limits truncate the bounded scan and mark partial/unknown", async (t) => {
	const root = makeRoot(t);
	for (let index = 0; index < 6; index += 1) {
		write(root, `out/file-${index}.dat`, `payload-${index}`);
	}
	const report = await withReadRoots([root], () =>
		auditComputationArtifacts({
			rootReal: root,
			expected: [{ slot: "s", path: "out/file-0.dat" }],
			limits: { maxFiles: 2 },
		}),
	);
	const data = auditOk(report);
	assert.equal(data.complete, false);
	assert.equal(data.partial, true);
	assert.equal(data.status, "partial");
	assert.equal(data.truncated, true);
	assert.ok(data.observed.totalFiles <= 2);
	assert.ok(data.warnings.some((warning: string) => /limit 2 reached|facts are partial/.test(warning)));
	assert.equal(data.completedSlots, 1);
});

test("computation audit: all expected slots complete only when every slot matches and nothing is truncated", async (t) => {
	const root = makeRoot(t);
	write(root, "results/alpha.txt", "alpha");
	write(root, "results/beta.txt", "beta");
	const report = await withReadRoots([root], () =>
		auditComputationArtifacts({
			rootReal: root,
			expected: [
				{
					slot: "alpha",
					path: "results/alpha.txt",
					label: "alpha",
					sha256: sha256("alpha"),
					bytes: 5,
				},
				{ slot: "beta", path: "results/beta.txt", sha256: sha256("beta"), bytes: 4 },
			],
			observedPaths: ["results/alpha.txt", "results/beta.txt"],
		}),
	);
	const data = auditOk(report);
	assert.equal(data.complete, true);
	assert.equal(data.status, "complete");
	assert.equal(data.completedSlots, 2);
	assert.equal(data.missingSlots, 0);
	assert.equal(data.partial, false);
	assert.equal(data.unreadable, false);
	assert.equal(data.conflict, false);
});

test("computation audit: 1/1 verified slot with reportedLogs 5/5 mismatch is not complete and emits finding/warning", async (t) => {
	const root = makeRoot(t);
	write(root, "out/result.dat", "one-result");
	write(root, "logs/run.log", "progress 5/5\n");
	const baseInput = {
		rootReal: root,
		expected: [{ slot: "slot-1", path: "out/result.dat", label: "result 1", bytes: 10 }],
		observedPaths: ["out/result.dat"],
	};
	const mismatch = await withReadRoots([root], () =>
		auditComputationArtifacts({
			...baseInput,
			reportedLogs: [{ path: "logs/run.log", label: "run log", reportedCompleted: 5, reportedTotal: 5 }],
		}),
	);
	const data = auditOk(mismatch);
	assert.equal(data.completedSlots, 1);
	assert.equal(data.totalSlots, 1);
	assert.equal(data.reportedLogs.claimsMatchActual, false);
	assert.equal(data.complete, false);
	assert.equal(data.status, "incomplete");
	assert.equal(data.partial, false);
	const mismatchFinding = data.findings.find((finding: any) => finding.code === "COMPUTATION_REPORTED_MISMATCH");
	assert.ok(mismatchFinding, JSON.stringify(data.findings));
	assert.equal(mismatchFinding.severity, "important");
	assert.equal(mismatchFinding.locator, "logs/run.log");
	assert.equal(mismatchFinding.reportedCompleted, 5);
	assert.equal(mismatchFinding.reportedTotal, 5);
	assert.equal(mismatchFinding.verifiedCompleted, 1);
	assert.equal(mismatchFinding.verifiedTotal, 1);
	assert.ok(data.warnings.some((warning: string) => /does not match verified slots 1\/1/.test(warning)));
	assert.equal(
		/all\s+(?:done|complete|completed)|5\/5\s+(?:success|succeeded|complete|completed|passed)/i.test(
			JSON.stringify(data),
		),
		false,
	);

	// Without the contradictory numeric claim, the same fully verified 1/1 slot is complete.
	const clean = await withReadRoots([root], () => auditComputationArtifacts(baseInput));
	const cleanData = auditOk(clean);
	assert.equal(cleanData.complete, true);
	assert.equal(cleanData.status, "complete");
	assert.equal(cleanData.findings.length, 0);
	assert.equal(
		cleanData.warnings.some((warning: string) => /reported progress/.test(warning)),
		false,
	);
});

test("computation audit: observed/expected overlap counts unique bytes once and duplicate observed declarations dedupe", async (t) => {
	const root = makeRoot(t);
	write(root, "out/x.bin", "0123456789");
	const report = await withReadRoots([root], () =>
		auditComputationArtifacts({
			rootReal: root,
			expected: [{ slot: "x", path: "out/x.bin", bytes: 10 }],
			observedPaths: ["out/x.bin", "out/x.bin"],
			limits: { maxTotalBytes: 10, maxFiles: 1 },
		}),
	);
	const data = auditOk(report);
	assert.equal(data.complete, true, JSON.stringify(data.warnings));
	assert.equal(data.partial, false);
	assert.equal(data.truncated, false);
	assert.equal(data.completedSlots, 1);
	assert.equal(data.slots[0].bytes, 10);
	assert.equal(data.observed.totalFiles, 1);
	assert.equal(data.observed.uniqueGroups, 1);
	assert.equal(data.observed.uniqueFiles, 1);
	assert.equal(data.observed.duplicateGroupCount, 0);
	assert.equal(data.observed.groups.length, 1);
	assert.equal(data.observed.groups[0].count, 1);
	assert.deepEqual(data.observed.groups[0].paths, ["out/x.bin"]);
	assert.equal(data.observed.rejectedCount, 0);
	// Scanned observed + expected referencing the same file also charges bytes once.
	const scanned = await withReadRoots([root], () =>
		auditComputationArtifacts({
			rootReal: root,
			expected: [{ slot: "x", path: "out/x.bin", bytes: 10 }],
			limits: { maxTotalBytes: 10 },
		}),
	);
	const scannedData = auditOk(scanned);
	assert.equal(scannedData.complete, true, JSON.stringify(scannedData.warnings));
	assert.equal(scannedData.partial, false);
	assert.equal(scannedData.observed.totalFiles, 1);
});

test("computation audit: interval-less overlap segments count unique standalone units consistently", async (t) => {
	const root = makeRoot(t);
	write(root, "a.txt", "a");
	const report = await withReadRoots([root], () =>
		auditComputationArtifacts({
			rootReal: root,
			expected: [{ slot: "a", path: "a.txt" }],
			observedPaths: ["a.txt"],
			overlaps: [
				{ task: "U", path: "a.txt" },
				{ task: "U", path: "a.txt" },
				{ task: "U", path: "b.txt" },
				{ task: "V", path: "a.txt", start: 0, end: 4 },
				{ task: "V", path: "a.txt", start: 2, end: 6 },
			],
		}),
	);
	const data = auditOk(report);
	const taskU = data.overlaps.tasks.find((task: any) => task.task === "U");
	assert.ok(taskU);
	assert.equal(taskU.rawSegments, 3);
	assert.equal(taskU.validSegments, 0);
	assert.equal(taskU.unintervaledSegments, 2);
	assert.equal(taskU.mergedSegments, 0);
	assert.equal(taskU.rawUnits, 2);
	assert.equal(taskU.mergedUnits, 0);
	assert.equal(taskU.completedUnits, 2);
	assert.equal(taskU.doubleCountedUnits, 0);
	assert.equal(taskU.doubleCountedSegments, 0);
	const taskV = data.overlaps.tasks.find((task: any) => task.task === "V");
	assert.ok(taskV);
	assert.equal(taskV.rawUnits, 8);
	assert.equal(taskV.mergedUnits, 6);
	assert.equal(taskV.completedUnits, 6);
	assert.equal(taskV.doubleCountedUnits, 2);
	assert.equal(data.overlaps.totalRawUnits, 10);
	assert.equal(data.overlaps.totalMergedUnits, 6);
	assert.equal(data.overlaps.totalCompletedUnits, 8);
	assert.equal(data.overlaps.totalDoubleCountedUnits, 2);
	assert.equal(data.overlaps.doubleCounted, true);
	assert.ok(data.warnings.some((warning: string) => /counted as one standalone unit/.test(warning)));
});

test("computation audit: limits.maxDepth=0 is accepted at the root boundary", async (t) => {
	const rootFlat = makeRoot(t);
	write(rootFlat, "root.txt", "root");
	const flat = await withReadRoots([rootFlat], () =>
		auditComputationArtifacts({
			rootReal: rootFlat,
			expected: [{ slot: "root", path: "root.txt" }],
			limits: { maxDepth: 0 },
		}),
	);
	const flatData = auditOk(flat);
	assert.equal(flatData.complete, true);
	assert.equal(flatData.partial, false);
	assert.equal(flatData.truncated, false);
	assert.equal(flatData.observed.scanned, true);
	assert.equal(flatData.observed.totalFiles, 1);
	assert.equal(flatData.limits.maxDepth, 0);

	const rootNested = makeRoot(t);
	write(rootNested, "out/nested.txt", "nested");
	const nested = await withReadRoots([rootNested], () =>
		auditComputationArtifacts({
			rootReal: rootNested,
			expected: [{ slot: "nested", path: "out/nested.txt" }],
			limits: { maxDepth: 0 },
		}),
	);
	const nestedData = auditOk(nested);
	assert.equal(nestedData.limits.maxDepth, 0);
	assert.equal(nestedData.truncated, true);
	assert.equal(nestedData.partial, true);
	assert.equal(nestedData.complete, false);
	assert.equal(nestedData.status, "partial");
	assert.ok(nestedData.warnings.some((warning: string) => /depth limit 0/.test(warning)));
});

test("LOGIC-MEMORY: single-file refs, notebooks, Makefile, CMakeLists, Fortran/C/C++/Julia/R and multi-dir trees are recognized", async (t) => {
	const root = makeRoot(t);
	const computeDir = join(root, "compute");
	mkdirSync(computeDir, { recursive: true });
	writeFileSync(join(computeDir, "run.py"), "print('run')\n");
	writeFileSync(join(computeDir, "Makefile"), "all:\n\ttrue\n");
	writeFileSync(join(computeDir, "params.toml"), "seed = 1\n");
	writeFileSync(join(computeDir, "analysis.ipynb"), "{}\n");
	writeFileSync(join(computeDir, "CMakeLists.txt"), "project(x)\n");
	write(root, "compute/leaf-f90/solver.f90", "program p\n");
	write(root, "compute/leaf-c/solver.c", "int main(void){return 0;}\n");
	write(root, "compute/leaf-cpp/solver.cpp", "int main(){return 0;}\n");
	write(root, "compute/leaf-jl/analysis.jl", "println(1)\n");
	write(root, "compute/leaf-r/analysis.R", "cat(1)\n");
	write(root, "compute/templates/base.tpl", "template\n");
	writeFileSync(
		join(computeDir, LOGIC_MEMORY_FILENAME),
		[
			"# Handwritten memory without fixed template headings",
			"Entry script: run.py",
			"Build with Makefile and CMakeLists.txt",
			"Config: params.toml; notebook analysis.ipynb",
			"Tree: leaf-f90/solver.f90, leaf-c/solver.c, leaf-cpp/solver.cpp, leaf-jl/analysis.jl, leaf-r/analysis.R",
			"Template: templates/base.tpl",
			"",
		].join("\n"),
	);
	await withReadRoots([root], async () => {
		const read = readLogicMemory(computeDir);
		assert.equal(read.exists, true);
		assert.equal(read.content?.includes("Handwritten memory"), true);
		const facts = read.facts;
		assert.ok(facts);
		assert.equal(facts.available, true);
		for (const expected of [
			"run.py",
			"Makefile",
			"params.toml",
			"analysis.ipynb",
			"CMakeLists.txt",
			"leaf-f90/solver.f90",
			"leaf-c/solver.c",
			"leaf-cpp/solver.cpp",
			"leaf-jl/analysis.jl",
			"leaf-r/analysis.R",
			"templates/base.tpl",
		]) {
			assert.ok(
				facts.referencedPaths.includes(expected),
				`referencedPaths missing ${expected}: ${facts.referencedPaths.join(", ")}`,
			);
			assert.ok(facts.existingPaths.includes(expected), `existingPaths missing ${expected}`);
		}
		for (const candidate of [
			"run.py",
			"Makefile",
			"params.toml",
			"analysis.ipynb",
			"CMakeLists.txt",
			"leaf-f90/solver.f90",
			"leaf-c/solver.c",
			"leaf-cpp/solver.cpp",
			"leaf-jl/analysis.jl",
			"leaf-r/analysis.R",
			"templates/base.tpl",
		]) {
			assert.ok(
				facts.observedEntryCandidates.includes(candidate),
				`entry candidate missing ${candidate}: ${facts.observedEntryCandidates.join(", ")}`,
			);
		}
		assert.equal(facts.partial, false);
	});
});

test("LOGIC-MEMORY: stale detection by hash and mtime, and partial flag when truncated", async (t) => {
	const root = makeRoot(t);
	const hashDir = join(root, "hash-compute");
	write(hashDir, LOGIC_MEMORY_FILENAME, `Entry: run.py sha256:${"0".repeat(64)}\n`);
	const script = join(hashDir, "run.py");
	mkdirSync(hashDir, { recursive: true });
	writeFileSync(script, "print('changed')\n");
	// ensure manual is not newer than run.py for the hash-only stale case
	const past = new Date(Date.now() - 60_000);
	utimesSync(script, past, past);
	const mtimeDir = join(root, "mtime-compute");
	mkdirSync(mtimeDir, { recursive: true });
	writeFileSync(join(mtimeDir, "solver.py"), "print(1)\n");
	writeFileSync(join(mtimeDir, LOGIC_MEMORY_FILENAME), "Entry: solver.py\n");
	const future = new Date(Date.now() + 60_000);
	utimesSync(join(mtimeDir, "solver.py"), future, future);
	const manyDir = join(root, "many-compute");
	mkdirSync(manyDir, { recursive: true });
	for (let index = 0; index < 5; index += 1) writeFileSync(join(manyDir, `file${index}.py`), "x\n");
	writeFileSync(join(manyDir, LOGIC_MEMORY_FILENAME), "No concrete entries\n");
	await withReadRoots([root], () => {
		const hashFacts = scanLogicMemoryFacts(hashDir);
		const hashStatus = hashFacts.pathStatus.find((entry) => entry.path === "run.py");
		assert.ok(hashStatus);
		assert.equal(hashStatus.status, "stale");
		assert.equal(hashStatus.reason, "hash_mismatch");
		assert.ok(hashFacts.stalePaths.includes("run.py"));
		const mtimeFacts = scanLogicMemoryFacts(mtimeDir);
		const mtimeStatus = mtimeFacts.pathStatus.find((entry) => entry.path === "solver.py");
		assert.ok(mtimeStatus);
		assert.equal(mtimeStatus.status, "stale");
		assert.equal(mtimeStatus.reason, "mtime_newer_than_manual");
		assert.ok(mtimeFacts.knowledgeGaps.some((gap) => gap.code === "LOGIC_MEMORY_STALE_PATH"));
		const truncatedFacts = scanLogicMemoryFacts(manyDir, { maxFiles: 2 });
		assert.equal(truncatedFacts.truncated, true);
		assert.equal(truncatedFacts.partial, true);
		assert.ok(truncatedFacts.warnings.some((warning) => /partial/.test(warning)));
		assert.ok(truncatedFacts.observedEntryCandidates.length <= 2);
	});
});

test("LOGIC-MEMORY: different computeDirs stay independent; missing manual gives hint without writing; read-only operations are zero-write", async (t) => {
	const root = makeRoot(t);
	const dirA = join(root, "compute-a");
	const dirB = join(root, "compute-b");
	const dirC = join(root, "compute-c");
	for (const dir of [dirA, dirB, dirC]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(dirA, LOGIC_MEMORY_FILENAME), "# A manual\nEntry: a.py\n");
	writeFileSync(join(dirA, "a.py"), "print('a')\n");
	writeFileSync(join(dirB, LOGIC_MEMORY_FILENAME), "# B manual\nEntry: b.py\n");
	writeFileSync(join(dirB, "b.py"), "print('b')\n");
	const beforeC = snapshot(dirC);
	await withReadRoots([root], () => {
		const readA = readLogicMemory(dirA);
		const readB = readLogicMemory(dirB);
		assert.match(readA.content ?? "", /A manual/);
		assert.match(readB.content ?? "", /B manual/);
		const inspectA = inspectLogicMemoryProduct(
			[
				{ id: "a", path: dirA },
				{ id: "b", path: dirB },
			],
			{ computeDir: "a" },
		);
		const inspectB = inspectLogicMemoryProduct(
			[
				{ id: "a", path: dirA },
				{ id: "b", path: dirB },
			],
			{ computeDir: "b" },
		);
		assert.equal(inspectA.ok && (inspectA.data.computeDir as string), "a");
		assert.equal(inspectB.ok && (inspectB.data.computeDir as string), "b");
		assert.match(String((inspectA as any).data.content), /A manual/);
		assert.match(String((inspectB as any).data.content), /B manual/);
		const missing = readLogicMemory(dirC);
		assert.equal(missing.exists, false);
		assert.equal(missing.guidance.length, 1);
		assert.match(missing.guidance[0], /missing/i);
		const factsMissing = scanLogicMemoryFacts(dirC);
		assert.ok(factsMissing.knowledgeGaps.some((gap) => gap.code === "LOGIC_MEMORY_MISSING"));
	});
	assert.deepEqual(snapshot(dirC), beforeC);
});

test("LOGIC-MEMORY: local line/section update preserves handwriting; backup/restore read back atomically", async (t) => {
	const root = makeRoot(t);
	const computeDir = join(root, "compute");
	mkdirSync(computeDir, { recursive: true });
	const manual = [
		"# My handwritten notes",
		"",
		"## Parameters",
		"MODIFY HERE: alpha = 1.0",
		"",
		"## Danger",
		"Never delete raw data.",
		"",
		"## Handwritten tail",
		"keep this line exactly",
		"",
	].join("\n");
	writeFileSync(join(computeDir, LOGIC_MEMORY_FILENAME), manual);
	const clock = { now: () => "2026-12-29T10:00:00.000Z" };
	const compute = { id: "local", path: computeDir };
	const context = writeContext(root);
	const snapshotBefore = snapshot(computeDir);
	await withReadRoots([root], async () => {
		// preview/apply local line update
		const linePreview = previewLogicMemoryProduct(compute, {
			line: 4,
			replacement: "MODIFY HERE: alpha = 2.0",
		});
		assert.equal(linePreview.action, "logic_memory_preview");
		const lineApplied = await withWriteAccess(context, () =>
			applyLogicMemoryProduct(
				compute,
				{ line: 4, replacement: "MODIFY HERE: alpha = 2.0" },
				{ previewDigest: linePreview.previewDigest, baseStateHash: linePreview.baseStateHash },
				{ kind: "user", source: "host" },
				{ clock },
			),
		);
		assert.equal(lineApplied.ok, true, JSON.stringify(lineApplied));
		const afterLine = readFileSync(join(computeDir, LOGIC_MEMORY_FILENAME), "utf8");
		assert.match(afterLine, /alpha = 2\.0/);
		assert.match(afterLine, /# My handwritten notes/);
		assert.match(afterLine, /Never delete raw data\./);
		assert.match(afterLine, /keep this line exactly/);
		// create explicit backup
		const backupPreview = previewLogicMemoryBackup(compute, { reason: "test" });
		const backupApplied = await withWriteAccess(context, () =>
			applyLogicMemoryBackup(
				compute,
				{ reason: "test" },
				{ previewDigest: backupPreview.previewDigest, baseStateHash: backupPreview.baseStateHash },
				{ kind: "user", source: "host" },
				{ clock },
			),
		);
		assert.equal(backupApplied.ok, true, JSON.stringify(backupApplied));
		assert.ok(backupApplied.ok);
		const backupId = String(backupApplied.data.backupId);
		assert.ok(backupId.startsWith(`${LOGIC_MEMORY_BACKUP_DIR}/`));
		assert.ok(existsSync(join(computeDir, ...backupId.split("/"))));
		// section replacement preserves outside handwriting
		const sectionPreview = previewLogicMemoryProduct(compute, {
			section: "Danger",
			replacement: "Never delete raw data.\nKeep backups before edits.",
		});
		const sectionApplied = await withWriteAccess(context, () =>
			applyLogicMemoryProduct(
				compute,
				{ section: "Danger", replacement: "Never delete raw data.\nKeep backups before edits." },
				{ previewDigest: sectionPreview.previewDigest, baseStateHash: sectionPreview.baseStateHash },
				{ kind: "user", source: "host" },
				{ clock },
			),
		);
		assert.equal(sectionApplied.ok, true, JSON.stringify(sectionApplied));
		const afterSection = readFileSync(join(computeDir, LOGIC_MEMORY_FILENAME), "utf8");
		assert.match(afterSection, /Keep backups before edits\./);
		assert.match(afterSection, /# My handwritten notes/);
		assert.match(afterSection, /keep this line exactly/);
		// restore the earlier backup and verify readback
		const restorePreview = previewLogicMemoryRestore(compute, { backupId });
		const restored = await withWriteAccess(context, () =>
			applyLogicMemoryRestore(
				compute,
				{ backupId },
				{ previewDigest: restorePreview.previewDigest, baseStateHash: restorePreview.baseStateHash },
				{ kind: "user", source: "host" },
				{ clock },
			),
		);
		assert.equal(restored.ok, true, JSON.stringify(restored));
		const afterRestore = readFileSync(join(computeDir, LOGIC_MEMORY_FILENAME), "utf8");
		assert.equal(afterRestore, afterLine);
		assert.equal(afterRestore.includes("Keep backups before edits."), false);
		// raw helper preview/apply with free-format content and explicit confirm
		const rawPreview = previewLogicMemoryUpdate(computeDir, {
			appendText: "## Appended note\nfree format allowed",
		});
		const rawApplied = previewLogicMemoryUpdate(computeDir, {
			appendText: "## Appended note\nfree format allowed",
		});
		assert.equal(rawPreview.previewDigest, rawApplied.previewDigest);
		const applied = withWriteAccess(context, () =>
			applyLogicMemoryUpdate(
				rawPreview,
				{ previewDigest: rawPreview.previewDigest, baseStateHash: rawPreview.baseStateHash },
				{ kind: "user", source: "host" },
				{ clock },
			),
		);
		assert.equal(applied.applied, true);
		assert.equal(
			hashLogicMemoryContent(readFileSync(join(computeDir, LOGIC_MEMORY_FILENAME), "utf8")),
			applied.afterHash,
		);
	});
	assert.notDeepEqual(snapshot(computeDir), snapshotBefore);
	// read-only call leaves tree untouched
	const afterEverything = snapshot(computeDir);
	await withReadRoots([root], () => {
		readLogicMemory(computeDir);
		scanLogicMemoryFacts(computeDir);
		inspectLogicMemoryProduct([compute], { computeDir: "local" });
	});
	assert.deepEqual(snapshot(computeDir), afterEverything);
});

function seededCodeProject(t: test.TestContext) {
	const root = makeRoot(t);
	seedProject(root);
	const statePath = join(root, "state", "state.json");
	const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, any>;
	const node = state.workflow.nodes[0];
	node.kind = "code";
	node.keyInfo.planState = "approved";
	node.keyInfo.currentPlan = "01-01";
	writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
	write(
		root,
		"phases/01-energy/work/CODE-PLAN.md",
		[
			"# CODE-PLAN",
			"",
			"## Functional Contract",
			"Compute a synthetic deterministic result.",
			"",
			"## Verification Plan",
			"Compare against the known test value.",
			"",
			"## Chunks",
			"1. Run the fixed command.",
			"",
			"## Stop Conditions",
			"Stop if the check fails.",
			"",
			"## Approval",
			"status: approved",
			"approved_by: user",
			"",
		].join("\n"),
	);
	write(root, "phases/01-energy/work/out.bin", "output-data");
	write(root, "phases/01-energy/source.txt", "input-data");
	return { root, statePath };
}

function mockProcessPort(
	behavior: (invocation: ValidatedProcessInvocation, index: number) => unknown,
): HostProcessPort & { readonly calls: ValidatedProcessInvocation[] } {
	const calls: ValidatedProcessInvocation[] = [];
	return {
		kind: "process",
		calls,
		async run(invocation) {
			calls.push(invocation);
			try {
				const result = behavior(invocation, calls.length - 1);
				return result as any;
			} catch (error) {
				return {
					ok: false,
					outcome: "unknown",
					error: {
						code: "IO_FAILED",
						message: error instanceof Error ? error.message : String(error),
						details: { reason: "process_run_failed" },
					},
				};
			}
		},
	};
}

test("CODE-LOG: optional metadata, mapped inputFiles/outputFiles artifacts, replay and legacy compatibility", async (t) => {
	const { root, statePath } = seededCodeProject(t);
	const clock = { now: () => "2026-12-29T10:00:00.000Z" };
	const outSha = sha256("output-data");
	const inSha = sha256("input-data");
	const payload = {
		phaseId: "01",
		entry: {
			outcome: "provisional",
			summary: "external synthetic run observed",
			exitCode: 0,
			inputFiles: ["phases/01-energy/source.txt"],
			outputFiles: ["phases/01-energy/work/out.bin"],
			samples: [
				{ sampleId: "s1", seed: 11, repeat: 1, relation: "independent" },
				{ sampleId: "s2", seed: 22, repeat: 1, relation: "independent" },
			],
			artifacts: [{ path: "phases/01-energy/work/extra.txt", sha256: sha256("extra"), bytes: 5, slot: "extra" }],
			computeDir: "local",
			cwd: "phases/01-energy/work",
			jobId: "job-2026-01",
		},
	};
	const context = writeContext(root);
	await withReadRoots([root], async () => {
		const previewRes = previewCodeLog(root, payload, { clock });
		assert.equal(previewRes.ok, true, JSON.stringify(previewRes));
		if (!previewRes.ok) return;
		const preview = previewRes.data;
		assert.equal(preview.mode, "external");
		assert.ok(preview.entry);
		assert.equal(preview.entry.artifacts?.length, 3);
		const mappedIn = preview.entry.artifacts?.find((artifact) => artifact.slot === "input");
		const mappedOut = preview.entry.artifacts?.find((artifact) => artifact.slot === "output");
		assert.deepEqual(mappedIn, {
			path: "phases/01-energy/source.txt",
			sha256: inSha,
			bytes: 10,
			slot: "input",
			verified: true,
		});
		assert.deepEqual(mappedOut, {
			path: "phases/01-energy/work/out.bin",
			sha256: outSha,
			bytes: 11,
			slot: "output",
			verified: true,
		});
		const selfReported = preview.entry.artifacts?.find((artifact) => artifact.slot === "extra");
		assert.equal(selfReported?.verified, false);
		assert.ok(preview.warnings.some((warning: string) => /verified:false/.test(warning)));
		assert.equal(preview.entry.computeDir, "local");
		assert.equal(preview.entry.cwd, "phases/01-energy/work");
		assert.equal(preview.entry.jobId, "job-2026-01");
		assert.equal(preview.entry.samples?.length, 2);
		const applyRes = await withWriteAccess(context, () =>
			applyCodeLog(
				root,
				payload,
				{ previewDigest: preview.previewDigest, baseStateHash: preview.baseStateHash },
				{ kind: "user", source: "host" },
				{ clock },
			),
		);
		assert.equal(applyRes.ok, true, JSON.stringify(applyRes));
		assert.equal(applyRes.ok && applyRes.outcome, "committed");
		assert.ok(applyRes.ok);
		const entry = applyRes.data.entry as Record<string, any>;
		assert.equal(entry.outcome, "provisional");
		assert.equal(entry.artifacts.length, 3);
		assert.equal(entry.samples.length, 2);
		// read replay validates hash and optional fields
		const paths = { projectRoot: root } as any;
		const read = readCodeLogState(
			{
				...paths,
				stateDir: join(root, "state"),
				statePath,
				workflowDir: join(root, "state", ".workflow"),
				backupsDir: join(root, "state", "backups"),
				phasesDir: join(root, "phases"),
				recordsDir: join(root, "records"),
				referencesDir: join(root, "references"),
				guidesDir: join(root, "guides"),
				archivedDir: join(root, "archived"),
				roadmapPath: join(root, "ROADMAP.md"),
				contextPath: join(root, "CONTEXT.md"),
				projectPath: join(root, "PROJECT.md"),
				projectDir: join(root, "project"),
				connectorsDir: join(root, "state", ".workflow", "connectors"),
			},
			"01",
		);
		assert.equal(read.entryCount, 1);
		assert.equal(read.lastEntry?.artifacts?.length, 3);
		assert.equal(read.lastEntry?.cwd, "phases/01-energy/work");
		// legacy record (no 0.0.10 optional fields) remains readable
		const legacyRoot = makeRoot(t);
		seedProject(legacyRoot);
		const legacyStatePath = join(legacyRoot, "state", "state.json");
		const legacyRaw = readFileSync(legacyStatePath, "utf8");
		const legacyStateHash = sha256(legacyRaw);
		const legacyUnsigned = {
			schemaVersion: "pg-code-log-1",
			kind: "code-execute",
			recordedAt: "2026-12-27T00:00:00.000Z",
			nodeId: "01",
			phaseId: "01",
			planId: "01-01",
			planPath: "phases/01-energy/work/CODE-PLAN.md",
			planHash: sha256("legacy-plan"),
			outcome: "provisional",
			summary: "legacy entry without new optional metadata",
			refs: [],
			evidenceRefs: [],
			source: "external",
			baseStateHash: legacyStateHash,
		};
		const legacyEntryHash = computeDigest(legacyUnsigned);
		const legacyEntry = { ...legacyUnsigned, entryHash: legacyEntryHash, digest: legacyEntryHash };
		const legacyLine = `${JSON.stringify(legacyEntry)}\n`;
		write(legacyRoot, "phases/01-energy/CODE-LOG.jsonl", legacyLine);
		write(legacyRoot, "phases/01-energy/work/CODE-LOG.jsonl", legacyLine);
		const legacyState = JSON.parse(legacyRaw) as Record<string, any>;
		legacyState.workflow.nodes[0].kind = "code";
		writeFileSync(legacyStatePath, `${JSON.stringify(legacyState, null, 2)}\n`);
		const legacyStateText = readFileSync(legacyStatePath, "utf8");
		const fixedUnsigned = { ...legacyUnsigned, baseStateHash: sha256(legacyStateText) };
		const fixedHash = computeDigest(fixedUnsigned);
		const fixedLine = `${JSON.stringify({ ...fixedUnsigned, entryHash: fixedHash, digest: fixedHash })}\n`;
		write(legacyRoot, "phases/01-energy/CODE-LOG.jsonl", fixedLine);
		write(legacyRoot, "phases/01-energy/work/CODE-LOG.jsonl", fixedLine);
		await withReadRoots([legacyRoot], () => {
			const legacyRead = readCodeLogState(
				{
					projectRoot: legacyRoot,
					stateDir: join(legacyRoot, "state"),
					statePath: legacyStatePath,
					workflowDir: join(legacyRoot, "state", ".workflow"),
					backupsDir: join(legacyRoot, "state", "backups"),
					phasesDir: join(legacyRoot, "phases"),
					recordsDir: join(legacyRoot, "records"),
					referencesDir: join(legacyRoot, "references"),
					guidesDir: join(legacyRoot, "guides"),
					archivedDir: join(legacyRoot, "archived"),
					roadmapPath: join(legacyRoot, "ROADMAP.md"),
					contextPath: join(legacyRoot, "CONTEXT.md"),
					projectPath: join(legacyRoot, "PROJECT.md"),
					projectDir: join(legacyRoot, "project"),
					connectorsDir: join(legacyRoot, "state", ".workflow", "connectors"),
				},
				"01",
			);
			assert.equal(legacyRead.entryCount, 1);
			assert.equal(legacyRead.lastEntry?.computeDir, undefined);
			assert.equal(legacyRead.lastEntry?.entryHash, fixedHash);
		});
	});
});

test("CODE-LOG: inputFiles/outputFiles reject traversal/symlinks and process mode never drops metadata; exit 0 stays provisional", async (t) => {
	const { root } = seededCodeProject(t);
	const clock = { now: () => "2026-12-29T10:00:00.000Z" };
	await withReadRoots([root], async () => {
		const traversal = previewCodeLog(
			root,
			{ phaseId: "01", entry: { outcome: "provisional", summary: "bad path", outputFiles: ["../outside.txt"] } },
			{ clock },
		);
		assert.equal(traversal.ok, false);
		assert.equal(!traversal.ok && traversal.error.code, "PATH_DENIED");
		const abs = previewCodeLog(
			root,
			{ phaseId: "01", entry: { outcome: "provisional", summary: "abs path", outputFiles: ["/etc/passwd"] } },
			{ clock },
		);
		assert.equal(abs.ok, false);
		const missing = previewCodeLog(
			root,
			{
				phaseId: "01",
				entry: {
					outcome: "provisional",
					summary: "missing output",
					outputFiles: ["phases/01-energy/work/nope.txt"],
				},
			},
			{ clock },
		);
		assert.equal(missing.ok, false);
		const badStats = previewCodeLog(
			root,
			{
				phaseId: "01",
				entry: {
					outcome: "provisional",
					summary: "bad meta",
					computeDir: "../escape",
					samples: [{ sampleId: "s", seed: 1 }],
				},
			},
			{ clock },
		);
		assert.equal(badStats.ok, false);
		const port = mockProcessPort((invocation) => {
			assert.equal(invocation.binary, "echo");
			assert.deepEqual(invocation.argv, ["hi"]);
			return {
				ok: true,
				data: { code: 0, signal: null, stdout: "hi\n", stderr: "", truncated: false, durationMs: 1 },
			};
		});
		const processWithFiles = previewCodeLog(
			root,
			{
				phaseId: "01",
				commands: [{ binary: "echo", args: ["hi"] }],
				inputFiles: ["phases/01-energy/source.txt"],
			},
			{ clock, processPort: port },
		);
		assert.equal(processWithFiles.ok, false);
		assert.equal(!processWithFiles.ok && processWithFiles.error.code, "INVALID_INPUT");
		// R-04: remote/network tools through the shared process port are denied
		for (const binary of ["ssh", "scp", "sftp", "rsync", "nc", "netcat", "curl", "wget"]) {
			const denied = previewCodeLog(
				root,
				{ phaseId: "01", commands: [{ binary, args: ["example"] }] },
				{ clock, processPort: port },
			);
			assert.equal(denied.ok, false, `expected binary ${binary} denied`);
			assert.equal(!denied.ok && denied.error.code, "PATH_DENIED");
			assert.equal(!denied.ok && denied.error.details?.reason, "process_binary_denied");
		}
		const deniedApply = await applyCodeLog(
			root,
			{ phaseId: "01", commands: [{ binary: "ssh", args: ["example"] }] },
			{ previewDigest: sha256("x"), baseStateHash: sha256("y") },
			{ kind: "user", source: "host" },
			{ clock, processPort: port },
		);
		assert.equal(deniedApply.ok, false);
		assert.equal(existsSync(join(root, "phases/01-energy/CODE-LOG.jsonl")), false);
		// python3/node remain allowed by the engine (process port is not an OS sandbox)
		for (const binary of ["python3", "node", "npm", "git"]) {
			const allowed = previewCodeLog(
				root,
				{ phaseId: "01", commands: [{ binary, args: ["--version"] }] },
				{ clock, processPort: port },
			);
			assert.equal(allowed.ok, true, `${binary} should remain allowed: ${JSON.stringify(allowed)}`);
		}
		// R-09: process mode cannot self-report artifacts
		const processArtifacts = previewCodeLog(
			root,
			{
				phaseId: "01",
				commands: [{ binary: "echo", args: ["hi"] }],
				artifacts: [{ path: "phases/01-energy/work/out.bin", sha256: sha256("output-data"), bytes: 11 }],
			},
			{ clock, processPort: port },
		);
		assert.equal(processArtifacts.ok, false);
		assert.equal(!processArtifacts.ok && processArtifacts.error.code, "INVALID_INPUT");
		assert.equal(!processArtifacts.ok && processArtifacts.error.details?.reason, "process_artifacts_unverified");

		const processPayload = {
			phaseId: "01",
			commands: [{ binary: "echo", args: ["hi"] }],
			summary: "process exit zero remains provisional",
			computeDir: "local",
			cwd: "work",
			samples: [{ sampleId: "proc-1", seed: 9 }],
			jobId: "job-proc-1",
		};
		const preview = previewCodeLog(root, processPayload, { clock, processPort: port });
		assert.equal(preview.ok, true, JSON.stringify(preview));
		if (!preview.ok) return;
		const context = writeContext(root, "stage3-code-process");
		const applied = await withWriteAccess(context, () =>
			applyCodeLog(
				root,
				processPayload,
				{ previewDigest: preview.data.previewDigest, baseStateHash: preview.data.baseStateHash },
				{ kind: "user", source: "host" },
				{ clock, processPort: port },
			),
		);
		assert.equal(applied.ok, true, JSON.stringify(applied));
		assert.ok(applied.ok);
		const entry = applied.data.entry as Record<string, any>;
		assert.equal(entry.outcome, "provisional");
		assert.equal(entry.computeDir, "local");
		assert.equal(entry.cwd, "work");
		assert.equal(entry.jobId, "job-proc-1");
		assert.equal(entry.samples?.[0]?.sampleId, "proc-1");
		assert.equal(entry.artifacts, undefined);
		assert.equal(port.calls.length, 1);
	});
});

test("CODE-LOG: tampered stored entry fails replay and symlink output is rejected", async (t) => {
	const { root } = seededCodeProject(t);
	const clock = { now: () => "2026-12-29T10:00:00.000Z" };
	const outside = join(root, "outside-secret.txt");
	writeFileSync(outside, "secret");
	symlinkSync(outside, join(root, "phases", "01-energy", "work", "link.txt"));
	const context = writeContext(root, "stage3-code-tamper");
	await withReadRoots([root], async () => {
		const symlinkRes = previewCodeLog(
			root,
			{
				phaseId: "01",
				entry: {
					outcome: "provisional",
					summary: "symlink output",
					outputFiles: ["phases/01-energy/work/link.txt"],
				},
			},
			{ clock },
		);
		assert.equal(symlinkRes.ok, false);
		const payload = {
			phaseId: "01",
			entry: {
				outcome: "provisional",
				summary: "valid external run",
				outputFiles: ["phases/01-energy/work/out.bin"],
				computeDir: "local",
			},
		};
		const previewRes = previewCodeLog(root, payload, { clock });
		assert.equal(previewRes.ok, true, JSON.stringify(previewRes));
		if (!previewRes.ok) return;
		const applied = await withWriteAccess(context, () =>
			applyCodeLog(
				root,
				payload,
				{ previewDigest: previewRes.data.previewDigest, baseStateHash: previewRes.data.baseStateHash },
				{ kind: "user", source: "host" },
				{ clock },
			),
		);
		assert.equal(applied.ok, true, JSON.stringify(applied));
		const logPath = join(root, "phases", "01-energy", "CODE-LOG.jsonl");
		const mirrorPath = join(root, "phases", "01-energy", "work", "CODE-LOG.jsonl");
		const tampered = readFileSync(logPath, "utf8").replace("valid external run", "tampered summary text");
		writeFileSync(logPath, tampered);
		writeFileSync(mirrorPath, tampered);
		assert.throws(
			() =>
				readCodeLogState(
					{
						projectRoot: root,
						stateDir: join(root, "state"),
						statePath: join(root, "state", "state.json"),
						workflowDir: join(root, "state", ".workflow"),
						backupsDir: join(root, "state", "backups"),
						phasesDir: join(root, "phases"),
						recordsDir: join(root, "records"),
						referencesDir: join(root, "references"),
						guidesDir: join(root, "guides"),
						archivedDir: join(root, "archived"),
						roadmapPath: join(root, "ROADMAP.md"),
						contextPath: join(root, "CONTEXT.md"),
						projectPath: join(root, "PROJECT.md"),
						projectDir: join(root, "project"),
						connectorsDir: join(root, "state", ".workflow", "connectors"),
					},
					"01",
				),
			/STATE_CORRUPT|failed validation|tampered/i,
		);
	});
});
