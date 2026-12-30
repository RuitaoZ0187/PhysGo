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
import { dirname, join, relative, sep } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolResult } from "@physgo/contracts";
import type {
	HostProcessPort,
	ValidatedProcessInvocation,
} from "../../features/workflow/src/engine/contracts/connectors.ts";
import { validateApplyToolInput } from "../../features/workflow/src/host/contract.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHost, type RuntimeHostOptions } from "../src/host.ts";

const READ = "workflow_read";
const APPLY = "workflow_apply";
const LOGIC_MEMORY_FILENAME = "LOGIC-MEMORY.md";

type Row = Record<string, any>;
type Payload = Record<string, unknown>;

interface Envelope {
	readonly ok: boolean;
	readonly op?: string;
	readonly outcome: string;
	readonly readOnly?: boolean;
	readonly write?: true;
	readonly result?: unknown;
	readonly error?: { readonly code: string; readonly message: string; readonly details?: Row };
	readonly warnings?: readonly string[];
}

function envelope(result: ToolResult): Envelope {
	const value = result.details as Envelope | undefined;
	assert.ok(value, JSON.stringify(result).slice(0, 800));
	assert.equal(result.isError === true, !value.ok, JSON.stringify(result).slice(0, 800));
	return value;
}

function sha(data: Buffer | string): string {
	return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

function snapshot(root: string) {
	const entries = readdirSync(root, { recursive: true, withFileTypes: true });
	const paths = [root, ...entries.map((entry) => join(entry.parentPath, entry.name))];
	return paths.sort().map((path) => {
		const stat = lstatSync(path, { bigint: true });
		return [relative(root, path), stat.mode, stat.mtimeNs, stat.isFile() ? sha(readFileSync(path)) : null];
	});
}

function snapshotExcluding(root: string, excludedRelative: string) {
	const entries = readdirSync(root, { recursive: true, withFileTypes: true });
	const excludedAbs = join(root, excludedRelative);
	const paths = [root, ...entries.map((entry) => join(entry.parentPath, entry.name))].filter((path) => {
		const rel = relative(root, path);
		return rel !== excludedRelative && !rel.startsWith(`${excludedRelative}${sep}`) && path !== excludedAbs;
	});
	return paths.sort().map((path) => {
		const stat = lstatSync(path, { bigint: true });
		return [relative(root, path), stat.mode, stat.mtimeNs, stat.isFile() ? sha(readFileSync(path)) : null];
	});
}

interface HostState {
	approvals: number;
	confirms: number;
	readonly confirmBodies: string[];
}

interface CodeHostFixture {
	readonly root: string;
	readonly cwd: string;
	readonly project: string | null;
	readonly compute: string;
	readonly sibling: string;
	readonly agentDir: string;
	readonly homeDir: string;
	readonly tmpDir: string;
	readonly hosts: RuntimeHost[];
	readonly state: HostState;
	readonly processCalls: ValidatedProcessInvocation[];
	apply(op: string, payload: Payload): Promise<ToolResult>;
	readInspect(payload: Payload): Promise<ToolResult>;
}

interface FixtureOptions {
	readonly withProject?: boolean;
	readonly externalCompute?: boolean;
	readonly withProcessPort?: boolean;
}

function writeFile(path: string, content: string | Buffer): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function seedApprovedCodeProject(project: string): void {
	seedProject(project);
	const statePath = join(project, "state", "state.json");
	const state = JSON.parse(readFileSync(statePath, "utf8")) as Row;
	const node = (state.workflow as Row).nodes[0] as Row;
	node.kind = "code";
	const keyInfo = node.keyInfo as Row;
	keyInfo.planState = "approved";
	keyInfo.currentPlan = "01-01";
	writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
	writeFile(
		join(project, "phases", "01-energy", "work", "CODE-PLAN.md"),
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
	writeFile(join(project, "phases", "01-energy", "work", "note.txt"), "metadata artifact\n");
}

async function buildCodeHost(t: TestContext, options: FixtureOptions = {}): Promise<CodeHostFixture> {
	const root = mkdtempSync(join(tmpdir(), "stage3-code-wiring-"));
	const cwd = join(root, "workspace");
	const project = options.withProject ? join(cwd, "project") : null;
	const compute = options.externalCompute ? join(cwd, "external-compute") : join(cwd, "compute");
	const sibling = join(cwd, "sibling");
	const work = join(cwd, "work");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const directory of [cwd, compute, sibling, work, agentDir, homeDir, tmpDir]) {
		mkdirSync(directory, { recursive: true });
	}
	if (project !== null) seedApprovedCodeProject(project);
	writeFile(join(sibling, "marker.txt"), "outside compute dir sentinel\n");
	const initialManual = "# LOGIC-MEMORY\n\n## Model\nOriginal parameter set.\n";
	writeFile(join(compute, LOGIC_MEMORY_FILENAME), initialManual);
	const configFile = join(agentDir, "workflow.json");
	writeFileSync(
		configFile,
		JSON.stringify({
			schemaVersion: 3,
			...(project !== null ? { projectRoot: project } : {}),
			computeDirs: [{ id: "ext", path: compute }],
		}),
	);
	const state: HostState = { approvals: 0, confirms: 0, confirmBodies: [] };
	const processCalls: ValidatedProcessInvocation[] = [];
	const processPort: HostProcessPort | undefined = options.withProcessPort
		? {
				kind: "process",
				async run(invocation) {
					processCalls.push({ ...invocation, argv: [...invocation.argv], env: { ...invocation.env } });
					return {
						ok: true,
						outcome: "read_only",
						data: {
							code: 0,
							signal: null,
							stdout: "mock process ok\n",
							stderr: "",
							truncated: false,
							durationMs: 1,
						},
					};
				},
			}
		: undefined;
	const hostOptions: RuntimeHostOptions = {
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
		...(processPort !== undefined ? { workflowConnectorPorts: { process: processPort } } : {}),
		session: { tools: [READ, APPLY] },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "synthetic code host fixture" }),
		approvalPort: {
			async requestApproval(request) {
				state.approvals += 1;
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				assert.equal(request.kind, APPLY);
				state.confirms += 1;
				state.confirmBodies.push(request.body ?? "");
				return { requestId: request.requestId, action: "approve" };
			},
		},
	};
	const host = await createRuntimeHost(hostOptions);
	const hosts: RuntimeHost[] = [host];
	t.after(async () => {
		for (const item of hosts) {
			try {
				await item.dispose();
			} catch {
				// synthetic cleanup best effort
			}
		}
		rmSync(root, { recursive: true, force: true });
	});
	return {
		root,
		cwd,
		project,
		compute,
		sibling,
		agentDir,
		homeDir,
		tmpDir,
		hosts,
		state,
		processCalls,
		apply(op: string, payload: Payload) {
			return host.runtime.executeTool(APPLY, { op, payload });
		},
		readInspect(payload: Payload) {
			return host.runtime.executeTool(READ, { op: "inspect", payload });
		},
	};
}

test("projectless host: authorized computeDir LOGIC-MEMORY inspect/preview/apply/backup/restore work while outside paths stay untouched and unauthorized ids fail", async (t) => {
	const fx = await buildCodeHost(t, { withProject: false });
	const computeRel = "compute";
	const initial = readFileSync(join(fx.compute, LOGIC_MEMORY_FILENAME), "utf8");
	const outsideBefore = snapshotExcluding(fx.cwd, computeRel);
	const siblingBefore = snapshot(fx.sibling);

	const inspectLogical = envelope(await fx.readInspect({ target: "logic-memory", computeDir: "ext" }));
	assert.equal(inspectLogical.ok, true, JSON.stringify(inspectLogical).slice(0, 1000));
	assert.equal(inspectLogical.outcome, "read_only");
	const inspectData = inspectLogical.result as Row;
	assert.equal(inspectData.computeDir, "ext");
	assert.equal(inspectData.exists, true);
	assert.equal(inspectData.content, initial);
	const inspectCode = envelope(await fx.readInspect({ target: "code", computeDir: "ext" }));
	assert.equal(inspectCode.ok, true, JSON.stringify(inspectCode).slice(0, 1000));
	assert.equal(inspectCode.outcome, "read_only");
	assert.equal((inspectCode.result as Row).exists, true);
	assert.equal(fx.state.confirms, 0);
	assert.deepEqual(snapshotExcluding(fx.cwd, computeRel), outsideBefore);
	assert.deepEqual(snapshot(fx.sibling), siblingBefore);

	const updated1 = "# LOGIC-MEMORY\n\n## Model\nUpdated parameter set one.\n";
	const preview = envelope(
		await fx.apply("code", {
			action: "logic_memory_preview",
			computeDir: "ext",
			content: updated1,
		}),
	);
	assert.equal(preview.ok, true, JSON.stringify(preview).slice(0, 1200));
	assert.equal(preview.outcome, "read_only");
	assert.equal(preview.write, true);
	assert.equal(fx.state.confirms, 1);
	const previewData = preview.result as Row;
	assert.equal(previewData.previewOnly, true);
	assert.equal(previewData.applied, false);
	assert.equal(readFileSync(join(fx.compute, LOGIC_MEMORY_FILENAME), "utf8"), initial);
	assert.deepEqual(snapshotExcluding(fx.cwd, computeRel), outsideBefore);

	const applied1 = envelope(
		await fx.apply("code", {
			action: "logic_memory_apply",
			computeDir: "ext",
			content: updated1,
		}),
	);
	assert.equal(applied1.ok, true, JSON.stringify(applied1).slice(0, 1200));
	assert.equal(applied1.outcome, "committed");
	assert.equal(fx.state.confirms, 2);
	const applied1Data = applied1.result as Row;
	assert.equal(applied1Data.computeDir, "ext");
	assert.equal(applied1Data.applied, true);
	assert.equal(applied1Data.readbackVerified, true);
	assert.equal(readFileSync(join(fx.compute, LOGIC_MEMORY_FILENAME), "utf8"), updated1);
	const firstBackupAbs = join(fx.compute, applied1Data.backupRelativePath);
	assert.equal(existsSync(firstBackupAbs), true);
	assert.equal(readFileSync(firstBackupAbs, "utf8"), initial);
	assert.deepEqual(snapshotExcluding(fx.cwd, computeRel), outsideBefore);

	const backup = envelope(await fx.apply("code", { action: "logic_memory_backup", computeDir: "ext" }));
	assert.equal(backup.ok, true, JSON.stringify(backup).slice(0, 1200));
	assert.equal(backup.outcome, "committed");
	assert.equal(fx.state.confirms, 3);
	assert.ok(String((backup.result as Row).backupId).startsWith(".logic-memory-backups/"));
	assert.deepEqual(snapshotExcluding(fx.cwd, computeRel), outsideBefore);

	const updated2 = "# LOGIC-MEMORY\n\n## Model\nUpdated parameter set two.\n";
	const applied2 = envelope(
		await fx.apply("code", {
			action: "logic_memory_apply",
			computeDir: "ext",
			content: updated2,
		}),
	);
	assert.equal(applied2.ok, true, JSON.stringify(applied2).slice(0, 1200));
	assert.equal(applied2.outcome, "committed");
	assert.equal(fx.state.confirms, 4);
	assert.equal(readFileSync(join(fx.compute, LOGIC_MEMORY_FILENAME), "utf8"), updated2);

	const restore = envelope(
		await fx.apply("code", {
			action: "logic_memory_restore",
			computeDir: "ext",
			backupId: String(applied1Data.backupRelativePath),
		}),
	);
	assert.equal(restore.ok, true, JSON.stringify(restore).slice(0, 1200));
	assert.equal(restore.outcome, "committed");
	assert.equal(fx.state.confirms, 5);
	const restoreData = restore.result as Row;
	assert.equal(restoreData.readbackVerified, true);
	assert.equal(readFileSync(join(fx.compute, LOGIC_MEMORY_FILENAME), "utf8"), initial);
	assert.deepEqual(snapshotExcluding(fx.cwd, computeRel), outsideBefore);
	assert.deepEqual(snapshot(fx.sibling), siblingBefore);
	assert.equal(existsSync(join(fx.cwd, "state")), false);
	assert.equal(existsSync(join(fx.cwd, "PhysGo")), false);

	// Unauthorized id / raw path fail before confirmation with zero writes.
	const computeBeforeReject = snapshot(fx.compute);
	const confirmsBeforeReject = fx.state.confirms;
	for (const computeDir of ["missing", "../compute", String(fx.compute)]) {
		const rejected = envelope(
			await fx.apply("code", {
				action: "logic_memory_apply",
				computeDir,
				content: "# LOGIC-MEMORY\n\nForbidden.\n",
			}),
		);
		assert.equal(rejected.ok, false, `${computeDir}: ${JSON.stringify(rejected).slice(0, 500)}`);
		assert.equal(rejected.error?.code, "PATH_DENIED");
	}
	assert.equal(fx.state.confirms, confirmsBeforeReject);
	assert.deepEqual(snapshot(fx.compute), computeBeforeReject);

	// Other code actions still require a configured projectRoot.
	const planDenied = await fx.apply("code", { action: "plan", phaseId: "01", content: "# CODE-PLAN\n" });
	assert.equal(planDenied.isError, true);
	assert.equal((planDenied.details as { error?: { code?: string } })?.error?.code, "CONFIG_INVALID");
});

test("project host: external authorized computeDir LOGIC-MEMORY writes computeDir only and leaves project/outside untouched", async (t) => {
	const fx = await buildCodeHost(t, { withProject: true, externalCompute: true });
	assert.ok(fx.project);
	const projectBefore = snapshot(fx.project);
	const siblingBefore = snapshot(fx.sibling);
	const outsideBefore = snapshotExcluding(fx.cwd, "external-compute");
	const initial = readFileSync(join(fx.compute, LOGIC_MEMORY_FILENAME), "utf8");
	const updated = "# LOGIC-MEMORY\n\n## Model\nExternal compute update.\n";
	const preview = envelope(
		await fx.apply("code", {
			action: "logic_memory_preview",
			computeDir: "ext",
			content: updated,
		}),
	);
	assert.equal(preview.ok, true, JSON.stringify(preview).slice(0, 1200));
	assert.equal(fx.state.confirms, 1);
	const applied = envelope(
		await fx.apply("code", {
			action: "logic_memory_apply",
			computeDir: "ext",
			content: updated,
		}),
	);
	assert.equal(applied.ok, true, JSON.stringify(applied).slice(0, 1200));
	assert.equal(applied.outcome, "committed");
	assert.equal(fx.state.confirms, 2);
	const appliedData = applied.result as Row;
	assert.equal(appliedData.readbackVerified, true);
	assert.equal(readFileSync(join(fx.compute, LOGIC_MEMORY_FILENAME), "utf8"), updated);
	const backupAbs = join(fx.compute, String(appliedData.backupRelativePath));
	assert.equal(existsSync(backupAbs), true);
	assert.equal(readFileSync(backupAbs, "utf8"), initial);
	assert.deepEqual(snapshot(fx.project), projectBefore);
	assert.deepEqual(snapshot(fx.sibling), siblingBefore);
	// Only the authorized computeDir may change; cwd except external-compute is stable.
	assert.deepEqual(snapshotExcluding(fx.cwd, "external-compute"), outsideBefore);
});

test("code contract probes + host process mode: metadata keys and argv alias accepted, dangerous keys rejected", async (t) => {
	const command = {
		binary: "mocktool",
		argv: ["--flag", "value"],
		cwd: "work",
		timeoutMs: 1000,
		maxOutputBytes: 1024,
	};
	const processPayload: Payload = {
		action: "execute",
		phaseId: "01",
		commands: [command],
		summary: "host process mode with argv and metadata",
		cwd: "phases/01-energy/work",
		samples: [{ sampleId: "host-s1", seed: 7, repeat: 1, relation: "independent" }],
		jobId: "job-host-1",
	};
	const validation = validateApplyToolInput({ op: "code", payload: processPayload });
	assert.equal(validation.ok, true, validation.ok ? "" : validation.message);
	const argsValidation = validateApplyToolInput({
		op: "code",
		payload: { action: "execute", phaseId: "01", commands: [{ binary: "mocktool", args: ["--args-alias"] }] },
	});
	assert.equal(argsValidation.ok, true, argsValidation.ok ? "" : argsValidation.message);
	for (const dangerous of [
		{ action: "execute", phaseId: "01", commands: [{ binary: "mocktool", shell: true }] },
		{ action: "execute", phaseId: "01", commands: [{ binary: "mocktool", env: { A: "1" } }] },
		{ action: "execute", phaseId: "01", commands: [{ binary: "mocktool", command: "echo hi" }] },
	]) {
		const rejected = validateApplyToolInput({ op: "code", payload: dangerous });
		assert.equal(rejected.ok, false, JSON.stringify(rejected));
		if (!rejected.ok) assert.equal(rejected.code, "INVALID_INPUT");
	}
	const unknownField = validateApplyToolInput({
		op: "code",
		payload: { action: "execute", phaseId: "01", bogusField: true },
	});
	assert.equal(unknownField.ok, false);

	const fx = await buildCodeHost(t, { withProject: true, withProcessPort: true });
	const applied = envelope(await fx.apply("code", processPayload));
	assert.equal(applied.ok, true, JSON.stringify(applied).slice(0, 1500));
	assert.equal(applied.outcome, "committed");
	assert.equal(fx.state.confirms, 1);
	assert.equal(fx.processCalls.length, 1);
	assert.equal(fx.processCalls[0]!.binary, "mocktool");
	assert.deepEqual(fx.processCalls[0]!.argv, ["--flag", "value"]);
	assert.ok(fx.processCalls[0]!.cwd.endsWith(`${sep}phases${sep}01-energy${sep}work`));
	const result = applied.result as Row;
	const entry = result.entry as Row;
	assert.equal(entry.cwd, "phases/01-energy/work");
	assert.equal(entry.jobId, "job-host-1");
	assert.equal(entry.samples.length, 1);
	assert.equal(entry.samples[0].sampleId, "host-s1");
	const processArtifacts = envelope(
		await fx.apply("code", {
			...processPayload,
			artifacts: [
				{
					path: "phases/01-energy/work/note.txt",
					sha256: sha("metadata artifact\n"),
					bytes: Buffer.byteLength("metadata artifact\n"),
					slot: "note",
				},
			],
		}),
	);
	assert.equal(processArtifacts.ok, false, JSON.stringify(processArtifacts).slice(0, 1000));
	if (!processArtifacts.ok) {
		assert.equal(processArtifacts.error?.code, "INVALID_INPUT");
		assert.match(processArtifacts.error?.message ?? "", /self-report artifacts|process_artifacts_unverified/i);
	}
	const statePath = join(fx.project!, "state", "state.json");
	const state = JSON.parse(readFileSync(statePath, "utf8")) as Row;
	assert.equal(((state.workflow as Row).nodes as Row[])[0]!.status, "planned");
});

test("W06: two implementation tasks retain isolated approved and draft material", async (t) => {
	const fx = await buildCodeHost(t, { withProject: true, withProcessPort: true });
	const content = readFileSync(join(fx.project!, "phases/01-energy/work/CODE-PLAN.md"), "utf8");
	const taskA = { phaseId: "01", planId: "01-01", taskId: "check" };
	const taskB = { ...taskA, taskId: "scan" };
	const planA = envelope(await fx.apply("code", { ...taskA, action: "plan", content }));
	assert.ok(planA.ok, JSON.stringify(planA).slice(0, 650));
	assert.equal((planA.result as Row).targetPath, "phases/01-energy/work/01-01-check/CODE-PLAN.md");
	const planB = envelope(
		await fx.apply("code", {
			...taskB,
			action: "plan",
			content: content.replace("status: approved", "status: draft").replace("approved_by: user", ""),
		}),
	);
	assert.ok(planB.ok, JSON.stringify(planB).slice(0, 650));
	const run = {
		action: "execute",
		commands: [{ binary: "mocktool", argv: ["--flag", "value"] }],
		summary: "Run task A",
	};
	const done = envelope(await fx.apply("code", { ...taskA, ...run }));
	assert.ok(done.ok, JSON.stringify(done).slice(0, 650));
	assert.equal((done.result as Row).entry.planPath, (planA.result as Row).targetPath);
	assert.equal(envelope(await fx.apply("code", { ...taskB, ...run })).ok, false);
	assert.equal(fx.processCalls.length, 1);
	for (const [task, count] of [
		[taskA, 1],
		[taskB, 0],
	] as const) {
		const inspected = envelope(await fx.readInspect({ target: "code", ...task }));
		assert.ok(inspected.ok, JSON.stringify(inspected).slice(0, 650));
		assert.equal((inspected.result as Row).codeLog.entryCount, count);
	}
	assert.equal(readFileSync(join(fx.project!, "phases/01-energy/work/CODE-PLAN.md"), "utf8"), content);
});
