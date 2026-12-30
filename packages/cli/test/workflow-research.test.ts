import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import type { DialogRequest, ToolResult } from "@physgo/contracts";
import { probeBwrap } from "@physgo/permission";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost } from "../src/host.ts";

const source = `STEP = 1/8

def f(x):
    return x * x

derivative = (f(1 + STEP) - f(1)) / STEP
error = abs(derivative - 2.0)
status = "PASS" if error < 0.08 else "FAIL"
print(f"h={STEP} derivative={derivative} error={error:.6f} threshold=0.08 {status}")
`;
const coarseLine = "h=0.125 derivative=2.125 error=0.125000 threshold=0.08 FAIL";
const fineLine = "h=0.0625 derivative=2.0625 error=0.062500 threshold=0.08 PASS";
const evidence = "guides/convergence.md";
const nextStep = "Review the draft plan before comparing an independent convergence estimate.";
const description = "Forward difference exceeds the 0.08 error threshold at h=1/8.";
const validity = "Forward difference for f(x)=x^2 at x=1, h=1/8, error threshold 0.08";

function sha256(bytes: Buffer | string) {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function tree(root: string) {
	const files = [
		root,
		...readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => join(entry.parentPath, entry.name)),
	];
	return files.sort().map((file) => {
		const stat = lstatSync(file, { bigint: true });
		assert.ok(stat.isDirectory() || stat.isFile(), file);
		return [relative(root, file), stat.mode, stat.mtimeNs, stat.isFile() ? sha256(readFileSync(file)) : null];
	});
}

function expectSuccess(result: ToolResult) {
	assert.notEqual(result.isError, true, JSON.stringify(result));
	return result.details;
}

function readRun(result: ToolResult, expected: string) {
	const details = expectSuccess(result) as { exitCode: number; output: string };
	assert.equal(details.exitCode, 0, details.output);
	const [version, observation, ...extra] = details.output.trim().split("\n");
	assert.match(version, /^Python 3\.\d+\.\d+$/);
	assert.equal(observation, expected);
	assert.deepEqual(extra, []);
	return { version, observation, hash: sha256(details.output) };
}

test("local Workflow connects real isolated numerical results to a stable project evidence link and fresh-session resume", async (t) => {
	const sandbox = probeBwrap();
	if (!sandbox.ok) {
		t.skip(`Real bubblewrap unavailable: ${sandbox.message}`);
		return;
	}
	const root = mkdtempSync(join(tmpdir(), "workflow-research-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const project = join(cwd, "project");
	const work = join(cwd, "work");
	for (const directory of [project, work, agentDir, homeDir, tmpDir]) mkdirSync(directory, { recursive: true });
	seedProject(project);
	writeFileSync(join(agentDir, "workflow.json"), JSON.stringify({ schemaVersion: 3, projectRoot: project }));
	const hostOptions = {
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
	};
	const confirmations: DialogRequest[] = [];
	const host = await createRuntimeHost({
		...hostOptions,
		workflow: "local",
		workflowWriteRoot: work,
		session: { tools: ["write", "edit", "bash", "workflow_apply", "workflow_read"] },
		approvalPort: {
			async requestApproval(request) {
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				assert.equal(request.kind, "workflow_apply");
				confirmations.push(request);
				return { requestId: request.requestId, action: "approve" };
			},
		},
	});
	t.after(() => host.dispose());
	const priorSessionId = host.runtime.session.id;
	const projectBefore = tree(project);
	const script = "work/deriv.py";
	const command = "python3 --version && python3 -B work/deriv.py";
	expectSuccess(await host.runtime.executeTool("write", { path: script, content: source }));
	const coarseSource = readFileSync(join(cwd, script));
	assert.equal(coarseSource.toString("utf8"), source);
	const coarse = readRun(await host.runtime.executeTool("bash", { command }), coarseLine);
	expectSuccess(
		await host.runtime.executeTool("edit", { path: script, oldText: "STEP = 1/8", newText: "STEP = 1/16" }),
	);
	const fineSource = readFileSync(join(cwd, script));
	assert.equal(fineSource.toString("utf8"), source.replace("STEP = 1/8", "STEP = 1/16"));
	const fine = readRun(await host.runtime.executeTool("bash", { command }), fineLine);
	assert.equal(coarse.version, fine.version);
	assert.notEqual(coarse.hash, fine.hash);
	assert.deepEqual(tree(project), projectBefore);
	assert.equal(confirmations.length, 0);

	async function apply(op: string, payload: Record<string, unknown>) {
		const value = expectSuccess(await host.runtime.executeTool("workflow_apply", { op, payload })) as {
			result: unknown;
		};
		assert.partialDeepStrictEqual(value, { op, ok: true, outcome: "committed", write: true });
		return value.result;
	}

	const notes = [
		"Finite differences for f(x)=x^2 at x=1. Reference derivative: 2. Error threshold: 0.08.",
		`Interpreter: ${coarse.version}. Commands: ${command}.`,
		`Coarse source: ${sha256(coarseSource)}. Stdout: ${coarse.hash}.`,
		coarse.observation,
		`Fine source: ${sha256(fineSource)}. Stdout: ${fine.hash}.`,
		fine.observation,
	].join("\n");
	await apply("record", {
		type: "guide",
		topic: "convergence",
		content: notes,
		scope: "project",
		mode: "append",
		phaseId: "01",
	});
	const captured = readFileSync(join(project, evidence), "utf8");
	for (const line of notes.split("\n")) assert.ok(captured.includes(line), line);
	assert.partialDeepStrictEqual(
		await apply("record", {
			type: "negative",
			phaseId: "01",
			description,
			validity,
			units: "dimensionless",
			verified: "unverified",
			evidenceRefs: [evidence],
			select: true,
		}),
		{ recordId: "R2", targetPath: "records/R2.json" },
	);
	await apply("save", {
		phaseId: "01",
		nextStep,
		handoff: {
			note: "The coarse run failed the threshold; the finer run passed.",
			nextAction: nextStep,
			resumePointer: evidence,
		},
	});
	assert.equal(confirmations.length, 3);
	assert.equal(readFileSync(join(project, evidence), "utf8"), captured);
	const afterSave = tree(project);
	await host.dispose();

	const fresh = await createRuntimeHost({ ...hostOptions, workflow: "read", session: { tools: ["workflow_read"] } });
	t.after(() => fresh.dispose());
	assert.notEqual(fresh.runtime.session.id, priorSessionId);
	const resume = expectSuccess(
		await fresh.runtime.executeTool("workflow_read", { op: "resume", payload: { phaseId: "01" } }),
	) as {
		result: { phase: { nextStep: string }; results: { selected: { qualifiedId: string }[] }; handoff: string };
	};
	assert.partialDeepStrictEqual(resume, { ok: true, outcome: "read_only", result: { phase: { nextStep } } });
	const result = resume.result.results.selected.filter((record) => record.qualifiedId === "01:R2");
	assert.equal(result.length, 1);
	assert.partialDeepStrictEqual(result[0], {
		outcome: "negative",
		description,
		validity,
		units: "dimensionless",
		evidenceRefs: [evidence],
		evidenceStatus: "unverified",
		recordPath: "records/R2.json",
	});
	assert.ok(resume.result.handoff.includes(evidence));
	assert.equal(readFileSync(join(project, evidence), "utf8"), captured);
	assert.deepEqual(tree(project), afterSave);
});
