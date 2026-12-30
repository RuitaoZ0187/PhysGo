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
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolResult } from "@physgo/contracts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHost } from "../src/host.ts";

const READ = "workflow_read";
const APPLY = "workflow_apply";
const TOOLS = ["read", "write", "edit", "bash", READ, APPLY];

type Payload = Record<string, unknown>;
type DecisionAction = "approve" | "deny" | "cancel";

interface Envelope {
	readonly ok: boolean;
	readonly op: string;
	readonly outcome: string;
	readonly readOnly: boolean;
	readonly write?: true;
	readonly result?: unknown;
	readonly warnings?: readonly string[];
	readonly error?: { readonly code: string; readonly message: string };
}

interface SandboxState {
	approvals: number;
	confirmations: number;
	decisionAction: DecisionAction;
	readonly confirmationBodies: string[];
	readonly confirmationKinds: string[];
}

interface ComputationHostFixture {
	readonly root: string;
	readonly cwd: string;
	readonly project: string;
	readonly work: string;
	readonly compute: string;
	readonly agentDir: string;
	readonly homeDir: string;
	readonly tmpDir: string;
	readonly host: RuntimeHost;
	readonly state: SandboxState;
	read(payload: Payload): Promise<ToolResult>;
	apply(op: string, payload: Payload): Promise<ToolResult>;
	inspect(target: string, payload?: Payload): Promise<ToolResult>;
}

const DERIV_SCRIPT = `from pathlib import Path

h = 1 / 8
x0 = 1.0
f = lambda x: x * x
derivative = (f(x0 + h) - f(x0)) / h
error = abs(derivative - 2.0)
status = "PASS" if error < 0.08 else "FAIL"
line = f"h={h} derivative={derivative:.3f} error={error:.3f} status={status}"
Path("work/out.txt").write_text(line + "\\n", encoding="utf-8")
print(line)
`;

const PARAMS_TOML = 'step = 0.125\nlabel = "synthetic"\n';
const MAKEFILE = "run:\n\tpython3 leaf-01/run.py\n\tpython3 leaf-02/run.py\n";
const NOTEBOOK = `${JSON.stringify(
	{
		cells: [
			{
				cell_type: "code",
				execution_count: null,
				metadata: {},
				outputs: [],
				source: ["print('synthetic notebook entry')\n"],
			},
		],
		metadata: {},
		nbformat: 4,
		nbformat_minor: 5,
	},
	null,
	2,
)}\n`;
const SINGLE_SCRIPT = "print('synthetic single-file entry')\n";

const CORE_PROJECT_FILES = [
	"state/state.json",
	"ROADMAP.md",
	"CONTEXT.md",
	"records/R1.json",
	"phases/01-energy/01-01-PLAN.md",
] as const;

function leafScript(leaf: string, offset: number): string {
	return `import pathlib

params_path = pathlib.Path(__file__).resolve().parent.parent / "template" / "params.toml"
values = {}
for line in params_path.read_text(encoding="utf-8").splitlines():
    if "=" in line:
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip()
step = float(values["step"])
energy = ${offset} + step
out_path = pathlib.Path(__file__).resolve().parent / "out.dat"
out_path.write_text(f"leaf=${leaf} energy={energy:.6f}\\n", encoding="utf-8")
print(f"${leaf} energy={energy:.6f}")
`;
}

function manualContent(alphaLine: string): string {
	return `${[
		"# Custom Lab Manual (free-form; no fixed template headings are required)",
		"",
		"Handwritten preface: this text must survive every local update.",
		"",
		"## Entry Points",
		"",
		"Single entry: single/run.py",
		"Leaf tree: leaf-01/run.py and leaf-02/run.py with template/params.toml",
		"Notebook: analysis.ipynb; make targets in Makefile",
		alphaLine,
		"",
		"## Notes",
		"",
		"handwritten note line that must survive section updates",
	].join("\n")}\n`;
}

function sha256(value: Buffer | string): string {
	return `sha256:${createHash("sha256").update(value).digest("hex")}`;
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

function coreProjectSnapshot(project: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const file of CORE_PROJECT_FILES) out[file] = sha256(readFileSync(join(project, file)));
	return out;
}

function envelope(result: ToolResult): Envelope {
	const value = result.details as Envelope | undefined;
	assert.ok(value, JSON.stringify(result).slice(0, 1000));
	assert.equal(result.isError === true, !value.ok, JSON.stringify(result).slice(0, 1000));
	return value;
}

function toolText(result: ToolResult): string {
	return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function write(root: string, file: string, content: string): void {
	const path = join(root, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content, "utf8");
}

function seedComputeTree(compute: string): void {
	write(compute, "template/params.toml", PARAMS_TOML);
	write(compute, "leaf-01/run.py", leafScript("leaf-01", 0));
	write(compute, "leaf-02/run.py", leafScript("leaf-02", 1));
	write(compute, "single/run.py", SINGLE_SCRIPT);
	write(compute, "Makefile", MAKEFILE);
	write(compute, "analysis.ipynb", NOTEBOOK);
}

async function openHost(t: TestContext): Promise<ComputationHostFixture> {
	const tempBase = join(process.cwd(), ".tmp");
	mkdirSync(tempBase, { recursive: true });
	const root = mkdtempSync(join(tempBase, "stage3-computation-host-"));
	let host: RuntimeHost | undefined;
	t.after(async () => {
		try {
			if (host) await host.dispose();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	const cwd = join(root, "workspace");
	const project = join(cwd, "project");
	const work = join(cwd, "work");
	const compute = join(project, "compute-work");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, project, work, compute, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	seedProject(project);
	writeFileSync(
		join(agentDir, "workflow.json"),
		JSON.stringify({
			schemaVersion: 3,
			projectRoot: project,
			computeDirs: [{ id: "local", path: compute }],
		}),
	);
	const state: SandboxState = {
		approvals: 0,
		confirmations: 0,
		decisionAction: "approve",
		confirmationBodies: [],
		confirmationKinds: [],
	};
	const openedHost = await createRuntimeHost({
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: {
			HOME: homeDir,
			TMPDIR: tmpDir,
			PI_CODING_AGENT_DIR: agentDir,
			PATH: "/usr/bin:/bin",
		},
		workflow: "local",
		session: { tools: TOOLS },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		includeAskUser: false,
		includeTodo: false,
		probeSandbox: () => ({ ok: true, message: "synthetic computation host fixture" }),
		approvalPort: {
			async requestApproval(request) {
				state.approvals += 1;
				return { requestId: request.requestId, status: "approved" as const };
			},
		},
		decisionPort: {
			async request(request) {
				state.confirmations += 1;
				state.confirmationKinds.push(request.kind);
				state.confirmationBodies.push(request.body ?? "");
				return { requestId: request.requestId, action: state.decisionAction };
			},
		},
	});
	host = openedHost;
	return {
		root,
		cwd,
		project,
		work,
		compute,
		agentDir,
		homeDir,
		tmpDir,
		host: openedHost,
		state,
		read(payload: Payload) {
			return openedHost.runtime.executeTool(READ, payload);
		},
		apply(op: string, payload: Payload) {
			return openedHost.runtime.executeTool(APPLY, { op, payload });
		},
		inspect(target: string, payload: Payload = {}) {
			return openedHost.runtime.executeTool(READ, { op: "inspect", payload: { target, ...payload } });
		},
	};
}

test("stage3 computation host: real local python script runs through bash and leaves seeded project state untouched", async (t) => {
	const fx = await openHost(t);
	assert.ok(fx.host.runtime.activeToolNames.includes("bash"), "host bash tool must be active for the sandbox fixture");
	const writeResult = await fx.host.runtime.executeTool("write", {
		path: "work/deriv.py",
		content: DERIV_SCRIPT,
	});
	assert.notEqual(writeResult.isError, true, JSON.stringify(writeResult).slice(0, 1000));
	assert.equal(readFileSync(join(fx.work, "deriv.py"), "utf8"), DERIV_SCRIPT);
	const projectBefore = coreProjectSnapshot(fx.project);
	const bashResult = await fx.host.runtime.executeTool("bash", { command: "python3 -B work/deriv.py" });
	assert.notEqual(bashResult.isError, true, JSON.stringify(bashResult).slice(0, 1000));
	const details = bashResult.details as { exitCode?: number | null; output?: string };
	assert.equal(details.exitCode, 0);
	const output = toolText(bashResult);
	assert.match(output, /exit=0/);
	assert.match(output, /h=0\.125 derivative=2\.125 error=0\.125 status=FAIL/);
	const outFile = join(fx.work, "out.txt");
	assert.equal(existsSync(outFile), true);
	assert.equal(readFileSync(outFile, "utf8").trim(), "h=0.125 derivative=2.125 error=0.125 status=FAIL");
	assert.deepEqual(coreProjectSnapshot(fx.project), projectBefore);
	assert.equal(fx.state.confirmations, 0);
	assert.equal(fx.state.approvals, 0);
});

test("stage3 computation host: multi-directory compute tree real run is audited complete via host workflow_read audit", async (t) => {
	const fx = await openHost(t);
	seedComputeTree(fx.compute);
	const projectBefore = coreProjectSnapshot(fx.project);
	const bashResult = await fx.host.runtime.executeTool("bash", {
		command: "python3 -B project/compute-work/leaf-01/run.py && python3 -B project/compute-work/leaf-02/run.py",
	});
	assert.notEqual(bashResult.isError, true, JSON.stringify(bashResult).slice(0, 1000));
	const bashDetails = bashResult.details as { exitCode?: number | null };
	assert.equal(bashDetails.exitCode, 0);
	const output = toolText(bashResult);
	assert.match(output, /leaf-01 energy=0\.125000/);
	assert.match(output, /leaf-02 energy=1\.125000/);
	const leaf1 = readFileSync(join(fx.compute, "leaf-01", "out.dat"), "utf8");
	const leaf2 = readFileSync(join(fx.compute, "leaf-02", "out.dat"), "utf8");
	assert.equal(leaf1, "leaf=leaf-01 energy=0.125000\n");
	assert.equal(leaf2, "leaf=leaf-02 energy=1.125000\n");
	assert.deepEqual(coreProjectSnapshot(fx.project), projectBefore);

	const expected = [
		{ slot: "leaf-01", path: "leaf-01/out.dat", sha256: sha256(leaf1), bytes: Buffer.byteLength(leaf1) },
		{ slot: "leaf-02", path: "leaf-02/out.dat", sha256: sha256(leaf2), bytes: Buffer.byteLength(leaf2) },
	];
	const beforeAudit = snapshot(fx.cwd);
	const gates = [fx.state.approvals, fx.state.confirmations];
	const auditEnvelope = envelope(
		await fx.read({
			op: "audit",
			payload: { kind: "computation", computeDir: "local", expected },
		}),
	);
	assert.equal(auditEnvelope.ok, true, JSON.stringify(auditEnvelope).slice(0, 1000));
	assert.equal(auditEnvelope.outcome, "read_only");
	assert.equal(auditEnvelope.readOnly, true);
	const report = auditEnvelope.result as Record<string, any>;
	assert.equal(report.kind, "computation");
	assert.equal(report.schemaVersion, "pg-computation-audit-1");
	assert.equal(report.factsOnly, true);
	assert.equal(report.advisory, true);
	assert.equal(report.readOnly, true);
	assert.equal(report.acceptanceJudged, false);
	assert.equal(report.scientificCorrectnessJudged, false);
	assert.equal(report.complete, true);
	assert.equal(report.status, "complete");
	assert.equal(report.totalSlots, 2);
	assert.equal(report.completedSlots, 2);
	assert.equal(report.missingSlots, 0);
	assert.deepEqual(
		report.slots.map((slot: Record<string, unknown>) => [slot.slot, slot.status, slot.sha256, slot.bytes]),
		[
			["leaf-01", "complete", expected[0].sha256, expected[0].bytes],
			["leaf-02", "complete", expected[1].sha256, expected[1].bytes],
		],
	);
	assert.equal(report.slots[0].hashMatches, true);
	assert.equal(report.slots[1].hashMatches, true);
	assert.equal(report.observed.scanned, true);
	assert.ok(report.observed.totalFiles >= 2);
	assert.equal(report.observed.duplicateGroupCount, 0);
	assert.equal(report.findings.length, 0);
	assert.deepEqual([fx.state.approvals, fx.state.confirmations], gates);
	assert.deepEqual(snapshot(fx.cwd), beforeAudit);
});

test("stage3 computation host: 5/5 manifest/log claim with one verified slot stays incomplete and non-misleading", async (t) => {
	const fx = await openHost(t);
	write(fx.compute, "out/result-1.dat", "one-real-result\n");
	write(
		fx.compute,
		"manifest.json",
		JSON.stringify(
			{
				entries: ["slot-1", "slot-2", "slot-3", "slot-4", "slot-5"],
				claimed: "all complete 5/5 success",
			},
			null,
			2,
		),
	);
	write(fx.compute, "logs/run.log", "progress 5/5 success all complete\n");
	const expected = [
		{ slot: "slot-1", path: "out/result-1.dat", label: "result 1" },
		{ slot: "slot-2", path: "out/result-2.dat" },
		{ slot: "slot-3", path: "out/result-3.dat" },
		{ slot: "slot-4", path: "out/result-4.dat" },
		{ slot: "slot-5", path: "out/result-5.dat" },
	];
	const beforeCompute = snapshot(fx.compute);
	const projectBefore = coreProjectSnapshot(fx.project);
	const gates = [fx.state.approvals, fx.state.confirmations];
	const auditEnvelope = envelope(
		await fx.read({
			op: "audit",
			payload: {
				kind: "computation",
				computeDir: "local",
				expected,
				observedPaths: ["out/result-1.dat"],
				reportedLogs: [
					{ path: "manifest.json", label: "manifest", reportedCompleted: 5, reportedTotal: 5 },
					{ path: "logs/run.log", label: "run log", reportedCompleted: 5, reportedTotal: 5 },
				],
			},
		}),
	);
	assert.equal(auditEnvelope.ok, true, JSON.stringify(auditEnvelope).slice(0, 1000));
	const report = auditEnvelope.result as Record<string, any>;
	assert.equal(report.kind, "computation");
	assert.equal(report.ok, false);
	assert.equal(report.complete, false);
	assert.equal(report.status, "incomplete");
	assert.equal(report.totalSlots, 5);
	assert.equal(report.completedSlots, 1);
	assert.equal(report.missingSlots, 4);
	assert.equal(report.partialSlots, 0);
	assert.equal(report.mismatchSlots, 0);
	assert.equal(report.slots[0].status, "complete");
	for (const slot of report.slots.slice(1)) assert.equal(slot.status, "missing");
	assert.equal(report.reportedLogs.claimsMatchActual, false);
	assert.equal(report.reportedLogs.claims.length, 2);
	for (const claim of report.reportedLogs.claims) assert.equal(claim.matchesActual, false);
	assert.ok(
		report.warnings.some((warning: string) => /does not match verified slots 1\/5/.test(warning)),
		JSON.stringify(report.warnings),
	);
	assert.ok(report.findings.some((finding: Record<string, unknown>) => finding.code === "COMPUTATION_SLOT_MISSING"));
	assert.ok(report.uncovered.some((item: string) => /facts only|scientific correctness and acceptance/i.test(item)));
	const misleading =
		/all\s+(?:done|complete|completed)|全部完成|5\/5\s+(?:success|succeeded|complete|completed|passed)/i;
	const reportJson = JSON.stringify(report);
	assert.doesNotMatch(reportJson, misleading);
	assert.deepEqual([fx.state.approvals, fx.state.confirmations], gates);
	assert.deepEqual(snapshot(fx.compute), beforeCompute);
	assert.deepEqual(coreProjectSnapshot(fx.project), projectBefore);
});

test("stage3 computation host: independent seeds count twice while copied outputs and overlapping resume intervals do not inflate", async (t) => {
	const fx = await openHost(t);
	const content = "energy=2.0\nconverged=true\n";
	write(fx.compute, "runs/seed-101.bin", content);
	write(fx.compute, "runs/seed-202.bin", content);
	write(fx.compute, "runs/copy-of-101.bin", content);
	const resume = {
		task: "T1",
		segments: [
			{ path: "runs/seed-101.bin", start: 0, end: 6, columns: ["energy"] },
			{ path: "runs/seed-202.bin", start: 4, end: 10, columns: ["energy"] },
		],
	};
	write(fx.compute, "runs/resume-intervals.json", JSON.stringify(resume, null, 2));
	const parsedResume = JSON.parse(readFileSync(join(fx.compute, "runs", "resume-intervals.json"), "utf8")) as {
		segments: readonly {
			readonly path: string;
			readonly start: number;
			readonly end: number;
			readonly columns: readonly string[];
		}[];
	};
	const sameSha = sha256(content);
	const bytes = Buffer.byteLength(content);
	const expected = [
		{ slot: "seed-101", path: "runs/seed-101.bin", sha256: sameSha, bytes },
		{ slot: "seed-202", path: "runs/seed-202.bin", sha256: sameSha, bytes },
	];
	const beforeCompute = snapshot(fx.compute);
	const projectBefore = coreProjectSnapshot(fx.project);
	const gates = [fx.state.approvals, fx.state.confirmations];
	const auditEnvelope = envelope(
		await fx.read({
			op: "audit",
			payload: {
				kind: "computation",
				computeDir: "local",
				expected,
				observedPaths: ["runs/seed-101.bin", "runs/seed-202.bin", "runs/copy-of-101.bin"],
				samples: [
					{
						sampleId: "seed-101",
						seed: 101,
						repeat: 1,
						relation: "independent",
						path: "runs/seed-101.bin",
						sha256: sameSha,
					},
					{
						sampleId: "seed-202",
						seed: 202,
						repeat: 1,
						relation: "random-repeat",
						path: "runs/seed-202.bin",
						sha256: sameSha,
					},
					{
						sampleId: "seed-101",
						seed: 101,
						repeat: 1,
						relation: "retry",
						path: "runs/copy-of-101.bin",
						sha256: sameSha,
					},
					{
						sampleId: "seed-202",
						seed: 202,
						repeat: 1,
						relation: "copy",
						path: "runs/seed-202.bin",
						sha256: sameSha,
					},
				],
				declaredOutputColumns: ["energy"],
				overlaps: parsedResume.segments.map((segment) => ({ task: "T1", ...segment })),
			},
		}),
	);
	assert.equal(auditEnvelope.ok, true, JSON.stringify(auditEnvelope).slice(0, 1000));
	const report = auditEnvelope.result as Record<string, any>;
	assert.equal(report.complete, true);
	assert.equal(report.completedSlots, 2);
	assert.equal(report.observed.totalFiles, 3);
	assert.equal(report.observed.duplicateGroupCount, 1);
	assert.equal(report.observed.duplicateGroups.length, 1);
	assert.equal(report.observed.duplicateGroups[0].count, 3);
	assert.equal(report.observed.duplicateGroups[0].duplicate, true);
	assert.deepEqual(report.observed.duplicateGroups[0].paths, [
		"runs/copy-of-101.bin",
		"runs/seed-101.bin",
		"runs/seed-202.bin",
	]);
	assert.equal(report.samples.totalEntries, 4);
	assert.equal(report.samples.independentSamples, 2);
	assert.equal(report.samples.duplicateEntries, 2);
	assert.equal(report.samples.retryEntries, 1);
	const shared = report.samples.independentByOutput.find((group: Record<string, unknown>) => group.sha256 === sameSha);
	assert.ok(shared);
	assert.equal(shared.independentSamples, 2);
	assert.deepEqual(shared.independentKeys, ["seed:101", "seed:202"]);
	const independentEntry = report.samples.entries.find(
		(entry: Record<string, unknown>) => entry.relation === "independent",
	);
	assert.ok(independentEntry);
	assert.equal(independentEntry.countedIndependent, true);
	assert.equal(independentEntry.duplicate, false);
	const randomRepeatEntry = report.samples.entries.find(
		(entry: Record<string, unknown>) => entry.relation === "random-repeat",
	);
	assert.ok(randomRepeatEntry);
	assert.equal(randomRepeatEntry.countedIndependent, true);
	assert.equal(randomRepeatEntry.duplicate, false);
	const retryEntry = report.samples.entries.find((entry: Record<string, unknown>) => entry.relation === "retry");
	assert.ok(retryEntry);
	assert.equal(retryEntry.countedIndependent, false);
	assert.equal(retryEntry.duplicate, true);
	const copyEntry = report.samples.entries.find((entry: Record<string, unknown>) => entry.relation === "copy");
	assert.ok(copyEntry);
	assert.equal(copyEntry.countedIndependent, false);
	assert.equal(copyEntry.duplicate, true);
	assert.equal(report.overlaps.doubleCounted, true);
	assert.equal(report.overlaps.totalRawSegments, 2);
	assert.equal(report.overlaps.totalMergedSegments, 1);
	assert.equal(report.overlaps.totalRawUnits, 12);
	assert.equal(report.overlaps.totalMergedUnits, 10);
	assert.equal(report.overlaps.totalCompletedUnits, 10);
	assert.equal(report.overlaps.totalDoubleCountedUnits, 2);
	const task = report.overlaps.tasks.find((item: Record<string, unknown>) => item.task === "T1");
	assert.ok(task);
	assert.equal(task.mergedSegments, 1);
	assert.equal(task.completedUnits, 10);
	assert.deepEqual(task.mergedIntervals, [{ start: 0, end: 10 }]);
	assert.deepEqual([fx.state.approvals, fx.state.confirmations], gates);
	assert.deepEqual(snapshot(fx.compute), beforeCompute);
	assert.deepEqual(coreProjectSnapshot(fx.project), projectBefore);
});

test("stage3 computation host: LOGIC-MEMORY inspect, preview, local apply, backup and restore stay free-form and confirmed", async (t) => {
	const fx = await openHost(t);
	seedComputeTree(fx.compute);
	const initialAlpha = "alpha = 1.0  # MODIFY HERE";
	const manual = manualContent(initialAlpha);
	const alphaLine = manual.split("\n").indexOf(initialAlpha) + 1;
	assert.ok(alphaLine > 0);

	// Missing manual: read-only inspect reports the gap, never creates or rewrites it.
	const missingBefore = snapshot(fx.cwd);
	const missingGates = [fx.state.approvals, fx.state.confirmations];
	const missingInspect = envelope(await fx.inspect("logic-memory", { computeDir: "local" }));
	assert.equal(missingInspect.ok, true, JSON.stringify(missingInspect).slice(0, 1000));
	assert.equal(missingInspect.outcome, "read_only");
	assert.equal(missingInspect.readOnly, true);
	const missingData = missingInspect.result as Record<string, any>;
	assert.equal(missingData.computeDir, "local");
	assert.equal(missingData.exists, false);
	assert.equal(missingData.content, null);
	assert.ok(
		missingData.guidance.some((line: string) => /missing/i.test(line) && /never auto-generate|propose/i.test(line)),
		JSON.stringify(missingData.guidance),
	);
	const codeInspectMissing = envelope(await fx.inspect("code", { computeDir: "local" }));
	assert.equal(codeInspectMissing.ok, true, JSON.stringify(codeInspectMissing).slice(0, 1000));
	const codeMissingData = codeInspectMissing.result as Record<string, any>;
	assert.equal(codeMissingData.computeDir, "local");
	assert.equal(codeMissingData.exists, false);
	assert.ok(
		codeMissingData.knowledgeGaps.some((gap: Record<string, unknown>) => gap.code === "LOGIC_MEMORY_MISSING"),
		JSON.stringify(codeMissingData.knowledgeGaps),
	);
	assert.equal(existsSync(join(fx.compute, "LOGIC-MEMORY.md")), false);
	assert.equal(existsSync(join(fx.compute, ".logic-memory-backups")), false);
	assert.deepEqual([fx.state.approvals, fx.state.confirmations], missingGates);
	assert.deepEqual(snapshot(fx.cwd), missingBefore);

	// Free-form handwritten manual: any bounded Markdown is valid, no fixed headings required.
	const manualPath = join(fx.compute, "LOGIC-MEMORY.md");
	writeFileSync(manualPath, manual, "utf8");
	const inspectAfterWrite = envelope(await fx.inspect("logic-memory", { computeDir: "local" }));
	assert.equal(inspectAfterWrite.ok, true, JSON.stringify(inspectAfterWrite).slice(0, 1000));
	const inspectData = inspectAfterWrite.result as Record<string, any>;
	assert.equal(inspectData.exists, true);
	assert.equal(inspectData.content, manual);
	assert.equal(inspectData.hash, sha256(manual));
	assert.equal(inspectData.bytes, Buffer.byteLength(manual));
	assert.equal(inspectData.chars, manual.length);

	const inspectCodeAfterWrite = envelope(await fx.inspect("code", { computeDir: "local" }));
	assert.equal(inspectCodeAfterWrite.ok, true, JSON.stringify(inspectCodeAfterWrite).slice(0, 1000));
	const codeData = inspectCodeAfterWrite.result as Record<string, any>;
	assert.equal(codeData.exists, true);
	assert.equal(codeData.content, manual);
	assert.equal(codeData.facts.available, true);
	assert.ok(
		codeData.facts.observedEntryCandidates.some((item: string) =>
			/Makefile|analysis\.ipynb|leaf-01\/run\.py|single\/run\.py|template\/params\.toml/.test(item),
		),
		JSON.stringify(codeData.facts.observedEntryCandidates),
	);
	assert.ok(
		codeData.facts.existingPaths.includes("leaf-01/run.py") &&
			codeData.facts.existingPaths.includes("Makefile") &&
			codeData.facts.existingPaths.includes("analysis.ipynb"),
		JSON.stringify(codeData.facts),
	);

	// Read-only inspect performs zero writes and asks for no confirmation.
	const beforeInspect = snapshot(fx.cwd);
	const inspectGates = [fx.state.approvals, fx.state.confirmations];
	const readback0 = envelope(await fx.inspect("logic-memory", { computeDir: "local" }));
	assert.equal(readback0.ok, true);
	assert.deepEqual([fx.state.approvals, fx.state.confirmations], inspectGates);
	assert.deepEqual(snapshot(fx.cwd), beforeInspect);

	// Preview only: confirmation is still required, but no file or backup is written.
	const previewGates = [fx.state.approvals, fx.state.confirmations];
	const previewEnvelope = envelope(
		await fx.apply("code", {
			action: "logic_memory_preview",
			computeDir: "local",
			section: "Notes",
			replacement: "preview text must not be written",
		}),
	);
	assert.equal(previewEnvelope.ok, true, JSON.stringify(previewEnvelope).slice(0, 1000));
	assert.equal(fx.state.approvals, previewGates[0] + 1);
	assert.equal(fx.state.confirmations, previewGates[1] + 1);
	assert.equal(fx.state.confirmationKinds.at(-1), "workflow_apply");
	assert.match(fx.state.confirmationBodies.at(-1) ?? "", /Preview digest:/);
	assert.match(fx.state.confirmationBodies.at(-1) ?? "", /no LOGIC-MEMORY\.md write occurs/i);
	const previewResult = previewEnvelope.result as Record<string, any>;
	assert.equal(previewResult.applied, false);
	assert.equal(previewResult.previewOnly, true);
	assert.equal(previewResult.changed, true);
	assert.match(previewResult.content, /preview text must not be written/);
	assert.equal(readFileSync(manualPath, "utf8"), manual);
	assert.equal(existsSync(join(fx.compute, ".logic-memory-backups")), false);

	// Local line patch: only the addressed line changes; handwritten preface/notes survive.
	const lineGates = [fx.state.approvals, fx.state.confirmations];
	const lineEnvelope = envelope(
		await fx.apply("code", {
			action: "logic_memory_apply",
			computeDir: "local",
			line: alphaLine,
			replacement: "alpha = 2.5  # MODIFY HERE",
		}),
	);
	assert.equal(lineEnvelope.ok, true, JSON.stringify(lineEnvelope).slice(0, 1000));
	assert.equal(lineEnvelope.outcome, "committed");
	assert.equal(lineEnvelope.readOnly, false);
	assert.equal(fx.state.approvals, lineGates[0] + 1);
	assert.equal(fx.state.confirmations, lineGates[1] + 1);
	const lineResult = lineEnvelope.result as Record<string, any>;
	assert.equal(lineResult.applied, true);
	assert.equal(lineResult.changed, true);
	assert.equal(lineResult.readbackVerified, true);
	assert.equal(lineResult.targetPath, manualPath);
	assert.equal(typeof lineResult.backupPath, "string");
	assert.equal(existsSync(lineResult.backupPath), true);
	assert.equal(readFileSync(lineResult.backupPath, "utf8"), manual);
	const afterLine = readFileSync(manualPath, "utf8");
	assert.match(afterLine, /^# Custom Lab Manual/);
	assert.match(afterLine, /alpha = 2\.5 {2}# MODIFY HERE/);
	assert.equal(afterLine.includes(initialAlpha), false);
	assert.match(afterLine, /handwritten note line that must survive section updates/);
	assert.equal(afterLine.split("\n").length, manual.split("\n").length);
	const lineReadback = envelope(await fx.inspect("logic-memory", { computeDir: "local" }));
	assert.equal(lineReadback.ok, true);
	assert.equal((lineReadback.result as Record<string, any>).content, afterLine);

	// Local section patch: update only that section and preserve other handwritten sections.
	const sectionGates = [fx.state.approvals, fx.state.confirmations];
	const sectionEnvelope = envelope(
		await fx.apply("code", {
			action: "logic_memory_apply",
			computeDir: "local",
			section: "Notes",
			replacement: "updated note: derived energy is 2.0\nsecond line preserved by manual",
		}),
	);
	assert.equal(sectionEnvelope.ok, true, JSON.stringify(sectionEnvelope).slice(0, 1000));
	assert.equal(fx.state.approvals, sectionGates[0] + 1);
	assert.equal(fx.state.confirmations, sectionGates[1] + 1);
	const afterSection = readFileSync(manualPath, "utf8");
	assert.match(afterSection, /^# Custom Lab Manual/);
	assert.match(afterSection, /Handwritten preface: this text must survive every local update\./);
	assert.match(afterSection, /alpha = 2\.5 {2}# MODIFY HERE/);
	assert.match(afterSection, /updated note: derived energy is 2\.0/);
	assert.equal(afterSection.includes("handwritten note line that must survive section updates"), false);
	assert.equal(afterSection.split("## Notes").length - 1, 1);
	const sectionReadback = envelope(await fx.inspect("logic-memory", { computeDir: "local" }));
	assert.equal(sectionReadback.ok, true);
	assert.equal((sectionReadback.result as Record<string, any>).content, afterSection);

	// Explicit backup action records the current manual and leaves it unchanged.
	const beforeBackupHash = sha256(afterSection);
	const backupGates = [fx.state.approvals, fx.state.confirmations];
	const backupEnvelope = envelope(await fx.apply("code", { action: "logic_memory_backup", computeDir: "local" }));
	assert.equal(backupEnvelope.ok, true, JSON.stringify(backupEnvelope).slice(0, 1000));
	assert.equal(backupEnvelope.outcome, "committed");
	assert.equal(fx.state.approvals, backupGates[0] + 1);
	assert.equal(fx.state.confirmations, backupGates[1] + 1);
	const backupResult = backupEnvelope.result as Record<string, any>;
	assert.equal(backupResult.action, "logic_memory_backup");
	assert.equal(backupResult.readbackVerified, true);
	assert.equal(backupResult.hash, beforeBackupHash);
	assert.equal(typeof backupResult.backupId, "string");
	assert.equal(backupResult.backupId.startsWith(".logic-memory-backups/"), true);
	assert.equal(existsSync(backupResult.backupPath), true);
	assert.equal(readFileSync(backupResult.backupPath, "utf8"), afterSection);
	assert.equal(readFileSync(manualPath, "utf8"), afterSection);

	// Modify again after backup, then restore the backup and read back its exact content.
	const tempEnvelope = envelope(
		await fx.apply("code", {
			action: "logic_memory_apply",
			computeDir: "local",
			section: "Notes",
			replacement: "temporary change that restore must revert",
		}),
	);
	assert.equal(tempEnvelope.ok, true, JSON.stringify(tempEnvelope).slice(0, 1000));
	assert.match(readFileSync(manualPath, "utf8"), /temporary change that restore must revert/);
	const restoreGates = [fx.state.approvals, fx.state.confirmations];
	const restoreEnvelope = envelope(
		await fx.apply("code", {
			action: "logic_memory_restore",
			computeDir: "local",
			backupId: backupResult.backupId,
		}),
	);
	assert.equal(restoreEnvelope.ok, true, JSON.stringify(restoreEnvelope).slice(0, 1000));
	assert.equal(restoreEnvelope.outcome, "committed");
	assert.equal(fx.state.approvals, restoreGates[0] + 1);
	assert.equal(fx.state.confirmations, restoreGates[1] + 1);
	const restoreResult = restoreEnvelope.result as Record<string, any>;
	assert.equal(restoreResult.action, "logic_memory_restore");
	assert.equal(restoreResult.restoredFrom, backupResult.backupId);
	assert.equal(restoreResult.readbackVerified, true);
	assert.equal(restoreResult.hash, beforeBackupHash);
	assert.equal(typeof restoreResult.backupRelativePath, "string");
	assert.equal(readFileSync(manualPath, "utf8"), afterSection);
	assert.match(readFileSync(restoreResult.backupPath, "utf8"), /temporary change that restore must revert/);
	const restoreReadback = envelope(await fx.inspect("logic-memory", { computeDir: "local" }));
	assert.equal(restoreReadback.ok, true);
	assert.equal((restoreReadback.result as Record<string, any>).content, afterSection);
	assert.equal((restoreReadback.result as Record<string, any>).hash, beforeBackupHash);
});

test("stage3 computation host: LOGIC-MEMORY unauthorized computeDir and cancelled/denied confirmations fail closed with zero writes", async (t) => {
	const fx = await openHost(t);
	seedComputeTree(fx.compute);
	const manual = manualContent("alpha = 1.0  # MODIFY HERE");
	const manualPath = join(fx.compute, "LOGIC-MEMORY.md");
	writeFileSync(manualPath, manual, "utf8");
	const before = snapshot(fx.cwd);
	const projectBefore = coreProjectSnapshot(fx.project);
	const baseConfirmations = fx.state.confirmations;

	// Unauthorized / raw-path computeDir: rejected before confirmation, zero writes.
	for (const badComputeDir of ["external", "../escape", "local/sub"]) {
		const denied = envelope(
			await fx.apply("code", {
				action: "logic_memory_apply",
				computeDir: badComputeDir,
				content: "# must not write\n",
			}),
		);
		assert.equal(denied.ok, false, JSON.stringify(denied).slice(0, 1000));
		assert.equal(denied.outcome, "not_committed");
		assert.match(denied.error?.code ?? "", /PATH_DENIED|INVALID_INPUT/);
		assert.equal(fx.state.confirmations, baseConfirmations);
		assert.equal(readFileSync(manualPath, "utf8"), manual);
		assert.deepEqual(snapshot(fx.cwd), before);
		assert.deepEqual(coreProjectSnapshot(fx.project), projectBefore);
	}

	// Denied confirmation: approval was requested, confirmation asked once, zero writes.
	fx.state.decisionAction = "deny";
	const approvalsBeforeDeny = fx.state.approvals;
	const denyConfirmations = fx.state.confirmations;
	const deniedConfirm = envelope(
		await fx.apply("code", {
			action: "logic_memory_apply",
			computeDir: "local",
			section: "Notes",
			replacement: "denied replacement must not be written",
		}),
	);
	assert.equal(deniedConfirm.ok, false, JSON.stringify(deniedConfirm).slice(0, 1000));
	assert.equal(deniedConfirm.outcome, "not_committed");
	assert.equal(deniedConfirm.error?.code, "USER_CANCELLED");
	assert.equal(fx.state.approvals, approvalsBeforeDeny + 1);
	assert.equal(fx.state.confirmations, denyConfirmations + 1);
	assert.match(fx.state.confirmationBodies.at(-1) ?? "", /Preview digest:/);
	assert.match(fx.state.confirmationBodies.at(-1) ?? "", /cancel\/deny writes nothing/i);
	assert.equal(readFileSync(manualPath, "utf8"), manual);
	assert.deepEqual(snapshot(fx.cwd), before);
	assert.deepEqual(coreProjectSnapshot(fx.project), projectBefore);

	// Cancelled confirmation: same fail-closed zero-write behavior.
	fx.state.decisionAction = "cancel";
	const canConfirmations = fx.state.confirmations;
	const cancelledConfirm = envelope(
		await fx.apply("code", {
			action: "logic_memory_apply",
			computeDir: "local",
			line: 1,
			replacement: "# cancelled replacement must not be written",
		}),
	);
	assert.equal(cancelledConfirm.ok, false, JSON.stringify(cancelledConfirm).slice(0, 1000));
	assert.equal(cancelledConfirm.outcome, "not_committed");
	assert.equal(cancelledConfirm.error?.code, "USER_CANCELLED");
	assert.equal(fx.state.confirmations, canConfirmations + 1);
	assert.equal(readFileSync(manualPath, "utf8"), manual);
	assert.deepEqual(snapshot(fx.cwd), before);
	assert.deepEqual(coreProjectSnapshot(fx.project), projectBefore);
	assert.equal(existsSync(join(fx.compute, ".logic-memory-backups")), false);

	// Restore approval mode and prove a confirmed write still succeeds after denials.
	fx.state.decisionAction = "approve";
	const committed = envelope(
		await fx.apply("code", {
			action: "logic_memory_apply",
			computeDir: "local",
			section: "Notes",
			replacement: "approved local replacement",
		}),
	);
	assert.equal(committed.ok, true, JSON.stringify(committed).slice(0, 1000));
	assert.equal(committed.outcome, "committed");
	const written = readFileSync(manualPath, "utf8");
	assert.match(written, /approved local replacement/);
	assert.match(written, /Handwritten preface: this text must survive every local update\./);
	const readback = envelope(await fx.inspect("logic-memory", { computeDir: "local" }));
	assert.equal(readback.ok, true);
	assert.equal((readback.result as Record<string, any>).content, written);
});
