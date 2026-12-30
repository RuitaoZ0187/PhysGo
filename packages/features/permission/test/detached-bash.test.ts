import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { FeatureContext, ToolExecutionContext, ToolRegistration, ToolResult } from "@physgo/contracts";
import { createManagedBuiltinToolsFeature, type ManagedBuiltinToolsOptions } from "../src/managed-tools.ts";
import { DETACHED_SUPERVISOR_PATH, type DetachedInfo, probeBwrap, resolveDetachedTaskPaths } from "../src/sandbox.ts";
import { createPermissionService } from "../src/service.ts";

const TEST_ROOT = fileURLToPath(new URL(`../../../../.tmp/detached-tests-${process.pid}/`, import.meta.url));
const SERVICE_URL = new URL("../src/service.ts", import.meta.url).href;
const MANAGED_URL = new URL("../src/managed-tools.ts", import.meta.url).href;

after(() => {
	rmSync(TEST_ROOT, { recursive: true, force: true });
});

function requireBwrap(t: TestContext): boolean {
	if (probeBwrap().ok) return true;
	t.skip("bwrap unavailable in test environment (probe failed)");
	return false;
}

function textOf(result: ToolResult): string {
	return result.content.map((block) => block.text).join("\n");
}

interface HarnessOptions {
	mode?: "ordinary" | "workflow" | "product";
	detachedOptions?: ManagedBuiltinToolsOptions["detachedOptions"];
}

function makeHarness(t: TestContext, options: HarnessOptions = {}) {
	mkdirSync(TEST_ROOT, { recursive: true });
	const root = mkdtempSync(join(TEST_ROOT, "detached-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace");
	const work = join(workspace, "work");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [workspace, work, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	const permission = createPermissionService({
		workspaceCwd: workspace,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PATH: "/usr/bin:/bin" },
		probeSandbox: () => ({ ok: true, message: "synthetic" }),
	});
	const tools = new Map<string, ToolRegistration>();
	const featureOptions: ManagedBuiltinToolsOptions = {
		...(options.mode === "workflow" ? { workflowWriteRoot: work } : {}),
		...(options.mode === "product" ? { strictWorkspace: true } : {}),
		...(options.detachedOptions ? { detachedOptions: options.detachedOptions } : {}),
	};
	createManagedBuiltinToolsFeature(permission, featureOptions).register({
		tools: {
			register(tool: ToolRegistration) {
				tools.set(tool.name, tool);
				return () => tools.delete(tool.name);
			},
			list: () => [...tools.values()],
		},
	} as unknown as FeatureContext);
	const bash = tools.get("bash");
	assert.ok(bash);
	const baseContext: ToolExecutionContext = {
		toolCallId: "call-bash",
		sessionId: "session-detached",
		cwd: workspace,
		sandbox: {
			mode: "workspace-write",
			workspace: permission.snapshot.workspace ?? workspace,
			writableRoots: permission.snapshot.writableRoots,
		},
	};
	return {
		root,
		workspace,
		work,
		agentDir,
		homeDir,
		tmpDir,
		permission,
		bash,
		baseContext,
		jobsDir: join(agentDir, "physgo", "background", "jobs"),
	};
}

function contextFor(
	h: ReturnType<typeof makeHarness>,
	overrides: Partial<ToolExecutionContext> = {},
): ToolExecutionContext {
	return { ...h.baseContext, ...overrides };
}

async function waitFor<T>(predicate: () => T | undefined | false, timeoutMs = 8000, intervalMs = 50): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			const value = predicate();
			if (value) return value;
		} catch (error) {
			lastError = error;
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	throw new Error(`timed out waiting for condition${lastError instanceof Error ? `: ${lastError.message}` : ""}`);
}

function readJsonFile(file: string): Record<string, unknown> | undefined {
	if (!existsSync(file)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

async function waitForResult(file: string, timeoutMs = 8000): Promise<Record<string, unknown>> {
	return waitFor(() => {
		const parsed = readJsonFile(file);
		return parsed && typeof parsed.status === "string" ? parsed : undefined;
	}, timeoutMs);
}

async function waitPidGone(pid: number, timeoutMs = 3000): Promise<void> {
	await waitFor(
		() => {
			try {
				process.kill(pid, 0);
				return false;
			} catch {
				return true;
			}
		},
		timeoutMs,
		25,
	);
}

function trackKill(t: TestContext, pid: number): void {
	t.after(() => {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// already gone
		}
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already gone
		}
	});
}

test("managed bash onOutput streams decoded UTF-8 chunks and callback errors never fail execution", async (t) => {
	if (!requireBwrap(t)) return;
	const h = makeHarness(t);
	const chunks: string[] = [];
	const loop = await h.bash.execute(contextFor(h, { onOutput: (chunk) => chunks.push(chunk) }), {
		command: "for i in $(seq 1 18); do printf '中文%02d\\n' \"$i\"; sleep 0.02; done",
	});
	assert.notEqual(loop.isError, true);
	const loopOutput = (loop.details as { output?: string }).output ?? "";
	assert.equal(chunks.join(""), loopOutput);
	assert.ok(chunks.length >= 2, `expected multiple onOutput chunks, got ${chunks.length}`);
	assert.ok(loopOutput.startsWith("中文01\n"));
	assert.ok(loopOutput.endsWith("中文18\n"));
	assert.equal(textOf(loop), `exit=0\n${loopOutput}`);

	// A UTF-8 code point split across two pipe writes must decode intact.
	const splitChunks: string[] = [];
	const split = await h.bash.execute(contextFor(h, { onOutput: (chunk) => splitChunks.push(chunk) }), {
		command: "printf '\\344'; sleep 0.08; printf '\\270\\255\\346\\226\\207\\n'",
	});
	assert.notEqual(split.isError, true);
	const splitOutput = (split.details as { output?: string }).output ?? "";
	assert.equal(splitOutput, "中文\n");
	assert.equal(splitChunks.join(""), splitOutput);

	let callbackCalls = 0;
	const throwing = await h.bash.execute(
		contextFor(h, {
			onOutput: () => {
				callbackCalls += 1;
				throw new Error("callback boom");
			},
		}),
		{ command: "printf 'still-ok\\n'" },
	);
	assert.equal(callbackCalls, 1);
	assert.notEqual(throwing.isError, true);
	assert.equal(textOf(throwing), "exit=0\nstill-ok\n");
	assert.equal((throwing.details as { exitCode?: number }).exitCode, 0);
	assert.equal((throwing.details as { output?: string }).output, "still-ok\n");

	// Host flags such as detached/onOutput are never accepted as model arguments.
	await assert.rejects(async () => {
		await h.bash.execute(h.baseContext, { command: "echo hi", detached: true });
	}, /unknown field: detached/);
	await assert.rejects(async () => {
		await h.bash.execute(h.baseContext, { command: "echo hi", onOutput: "model-controlled" });
	}, /unknown field: onOutput/);
});

test("managed bash verifies writable mounts afresh and can still inspect an unverifiable tree", async (t) => {
	if (!requireBwrap(t)) return;
	const h = makeHarness(t);
	const external = join(h.root, "approved");
	mkdirSync(external);
	const approved = contextFor(h, { approvedTargets: [{ path: external, kind: "directory", recursive: true }] });
	mkdirSync(join(h.workspace, "PhysGo"));
	const marker = join(h.workspace, "PhysGo", "state.json");
	writeFileSync(marker, "{}");
	const initial = await h.bash.execute(approved, {
		command: "printf updated > PhysGo/state.json && pwd > cwd.txt",
	});
	assert.equal(readFileSync(marker, "utf8"), "updated");
	assert.notEqual(initial.isError, true, textOf(initial));
	assert.equal(readFileSync(join(h.workspace, "cwd.txt"), "utf8").trim(), h.workspace);

	// A fresh call must discover both names of a new hard link under the approved bind.
	const state = join(external, "state", "state.json");
	mkdirSync(join(external, "state"));
	writeFileSync(state, "{}");
	linkSync(state, join(external, "alias"));
	const attempted = await h.bash.execute(approved, {
		command: `cd '${external}' && printf ok > ordinary && ! printf bad > alias && ! printf bad > state/state.json`,
	});
	assert.notEqual(attempted.isError, true, textOf(attempted));
	assert.equal(readFileSync(state, "utf8"), "{}");
	assert.equal(readFileSync(join(external, "ordinary"), "utf8"), "ok");

	const mounts = await h.bash.execute(h.baseContext, { command: "cat /proc/self/mountinfo" });
	const mount = (mounts.details as { output: string }).output
		.split("\n")
		.find((line) => line.split(" ")[4] === h.workspace);
	assert.match(mount?.split(" ")[5] ?? "", /^ro,/);
	if (process.getuid?.() === 0) return; // root can read mode 000
	chmodSync(h.work, 0);
	try {
		const inspection = await h.bash.execute(h.baseContext, { command: "cat cwd.txt" });
		assert.equal((inspection.details as { output: string }).output.trim(), h.workspace);
		await assert.rejects(async () => h.bash.execute(h.baseContext, { command: "pwd > refused" }), /Cannot verify/);
		assert.equal(existsSync(join(h.workspace, "refused")), false);
	} finally {
		chmodSync(h.work, 0o700);
	}
});

test("detached capability failures fail closed with BACKGROUND_DETACHED_UNAVAILABLE and start nothing", async (t) => {
	const cases: Array<[string, ManagedBuiltinToolsOptions["detachedOptions"]]> = [
		["missing bwrap", { bwrapPath: "/nonexistent/bwrap" }],
		["missing bash", { bashPath: "/nonexistent/bash" }],
		["missing node", { nodePath: "/nonexistent/node" }],
		["missing supervisor", { supervisorPath: "/nonexistent/detached-supervisor.mjs" }],
		[
			"failed probe",
			{
				probeBwrap: () => ({ ok: false, message: "synthetic probe failure" }),
			},
		],
	];
	for (const [label, detachedOptions] of cases) {
		const h = makeHarness(t, { detachedOptions });
		const marker = join(h.workspace, "should-not-exist");
		const result = await h.bash.execute(contextFor(h, { detached: true }), {
			command: `echo nope > '${marker}'`,
		});
		assert.equal(result.isError, true, label);
		assert.ok(textOf(result).startsWith("BACKGROUND_DETACHED_UNAVAILABLE:"), `${label}: ${textOf(result)}`);
		assert.equal((result.details as { code?: string }).code, "BACKGROUND_DETACHED_UNAVAILABLE", label);
		assert.equal(existsSync(marker), false, label);
		assert.equal(existsSync(join(h.agentDir, "physgo")), false, `${label} should not create managed paths`);
	}
});

test("detached rejects symlink segments, traversal task ids and symlinked managed files", async (t) => {
	// Symlinked managed jobs path segment.
	const h = makeHarness(t);
	const outside = join(h.root, "outside");
	mkdirSync(outside);
	mkdirSync(join(h.agentDir, "physgo"), { recursive: true });
	symlinkSync(outside, join(h.agentDir, "physgo", "background"));
	const linkedSegment = await h.bash.execute(contextFor(h, { detached: true }), { command: "echo nope" });
	assert.equal(linkedSegment.isError, true);
	assert.match(textOf(linkedSegment), /^BACKGROUND_DETACHED_UNAVAILABLE: .*symlinks are rejected/i);
	assert.equal(readdirSync(outside).length, 0);

	// Escaping task id rejected before any directory/file creation.
	const traversalHarness = makeHarness(t, { detachedOptions: { createTaskId: () => "../escape" } });
	const traversal = await traversalHarness.bash.execute(contextFor(traversalHarness, { detached: true }), {
		command: "echo nope",
	});
	assert.equal(traversal.isError, true);
	assert.match(textOf(traversal), /^BACKGROUND_DETACHED_UNAVAILABLE: invalid detached task id/);
	assert.equal(existsSync(join(traversalHarness.root, "escape.log")), false);
	assert.throws(
		() => resolveDetachedTaskPaths(traversalHarness.agentDir, "../escape"),
		/BACKGROUND_DETACHED_UNAVAILABLE: invalid detached task id/,
	);

	// Existing symlink at the target log path is rejected without following it.
	const taskId = "det-aaaaaaaaaaaaaaaa";
	const symlinkHarness = makeHarness(t, { detachedOptions: { createTaskId: () => taskId } });
	const jobsDir = join(symlinkHarness.agentDir, "physgo", "background", "jobs");
	mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
	chmodSync(join(symlinkHarness.agentDir, "physgo"), 0o700);
	chmodSync(join(symlinkHarness.agentDir, "physgo", "background"), 0o700);
	chmodSync(jobsDir, 0o700);
	const target = join(symlinkHarness.root, "symlink-target.log");
	writeFileSync(target, "original", { mode: 0o600 });
	symlinkSync(target, join(jobsDir, `${taskId}.log`));
	const linkedFile = await symlinkHarness.bash.execute(contextFor(symlinkHarness, { detached: true }), {
		command: `echo nope > '${join(symlinkHarness.workspace, "marker")}'`,
	});
	assert.equal(linkedFile.isError, true);
	assert.match(textOf(linkedFile), /^BACKGROUND_DETACHED_UNAVAILABLE: refusing symlink detached log path/);
	assert.equal(readFileSync(target, "utf8"), "original");
	assert.equal(existsSync(join(symlinkHarness.workspace, "marker")), false);

	// agentDir itself must be a real directory.
	const realAgent = join(h.root, "real-agent");
	mkdirSync(realAgent);
	const agentLink = join(h.root, "agent-link");
	symlinkSync(realAgent, agentLink);
	assert.throws(
		() => resolveDetachedTaskPaths(agentLink, "det-bbbbbbbbbbbbbbbb"),
		/BACKGROUND_DETACHED_UNAVAILABLE: agentDir must be a real directory/,
	);
});

test("detached managed bash survives launcher exit and persists log/result/marker under the managed jobs dir", async (t) => {
	if (!requireBwrap(t)) return;
	const h = makeHarness(t);
	const marker = join(h.workspace, "marker.txt");
	const scriptPath = join(h.root, "launcher.mjs");
	const script = `
const workspace = process.env.WS;
const agentDir = process.env.AGENT_DIR;
const homeDir = process.env.HOME_DIR;
const tmpDir = process.env.TMP_DIR;
const { createPermissionService } = await import(${JSON.stringify(SERVICE_URL)});
const { createManagedBuiltinToolsFeature } = await import(${JSON.stringify(MANAGED_URL)});
const permission = createPermissionService({
	workspaceCwd: workspace,
	agentDir,
	homeDir,
	tmpDir,
	env: { HOME: homeDir, TMPDIR: tmpDir, PATH: "/usr/bin:/bin" },
	probeSandbox: () => ({ ok: true, message: "child" }),
});
const tools = new Map();
createManagedBuiltinToolsFeature(permission).register({
	tools: {
		register(tool) {
			tools.set(tool.name, tool);
			return () => tools.delete(tool.name);
		},
		list: () => [...tools.values()],
	},
});
const bash = tools.get("bash");
let onOutputCalls = 0;
const started = Date.now();
const result = await bash.execute(
	{
		toolCallId: "child-bash",
		sessionId: "child-session",
		cwd: workspace,
		sandbox: {
			mode: "workspace-write",
			workspace: permission.snapshot.workspace ?? workspace,
			writableRoots: permission.snapshot.writableRoots,
		},
		detached: true,
		onOutput: () => {
			onOutputCalls += 1;
		},
	},
	{ command: process.env.DETACH_COMMAND },
);
console.log("__DETACHED_RESULT__" + JSON.stringify({ result, durationMs: Date.now() - started, onOutputCalls }));
`;
	writeFileSync(scriptPath, script, "utf8");
	const childStart = Date.now();
	const childOutcome = await new Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
		stdout: string;
		stderr: string;
	}>((resolve, reject) => {
		const child = spawn(process.execPath, [scriptPath], {
			cwd: h.workspace,
			env: {
				HOME: h.homeDir,
				TMPDIR: h.tmpDir,
				PATH: "/usr/bin:/bin",
				WS: h.workspace,
				AGENT_DIR: h.agentDir,
				HOME_DIR: h.homeDir,
				TMP_DIR: h.tmpDir,
				DETACH_COMMAND: `printf 'begin\\n'; sleep 1.5; printf 'after\\n' > '${marker}'; printf 'end\\n'`,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.once("error", reject);
		child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
	});
	const childElapsed = Date.now() - childStart;
	assert.equal(childOutcome.code, 0, childOutcome.stderr);
	assert.ok(childElapsed < 2500, `launcher node process should exit promptly, took ${childElapsed}ms`);
	const line = childOutcome.stdout.split("\n").find((entry) => entry.startsWith("__DETACHED_RESULT__"));
	assert.ok(line, `missing detached result marker; stdout=${childOutcome.stdout} stderr=${childOutcome.stderr}`);
	const childPayload = JSON.parse(line.slice("__DETACHED_RESULT__".length)) as {
		result: ToolResult;
		durationMs: number;
		onOutputCalls: number;
	};
	assert.equal(childPayload.onOutputCalls, 0, "detached execution must not call onOutput");
	assert.ok(childPayload.durationMs < 2000, `detached handshake took ${childPayload.durationMs}ms`);
	assert.notEqual(childPayload.result.isError, true, textOf(childPayload.result));
	const details = childPayload.result.details as { detached?: boolean; detachedInfo?: DetachedInfo };
	assert.equal(details.detached, true);
	const info = details.detachedInfo;
	assert.ok(info);
	trackKill(t, info.pid);
	assert.match(info.taskId, /^det-[0-9a-f]{32}$/);
	assert.equal(info.status, "running");
	assert.ok(Number.isSafeInteger(info.pid) && info.pid > 0);
	assert.equal(typeof info.startedAt, "number");
	assert.equal(info.logPath, join(h.jobsDir, `${info.taskId}.log`));
	assert.equal(info.resultPath, join(h.jobsDir, `${info.taskId}.result.json`));
	assert.equal(textOf(childPayload.result).includes("begin"), false, "detached text must not include command output");
	assert.ok(textOf(childPayload.result).includes(info.taskId));
	assert.ok(textOf(childPayload.result).includes(info.logPath));
	assert.ok(textOf(childPayload.result).includes(info.resultPath));
	// The launcher node process has exited while the command is still sleeping.
	assert.equal(existsSync(marker), false, "command should still be running after launcher exit");

	const resultJson = await waitForResult(info.resultPath, 8000);
	assert.equal(resultJson.version, 1);
	assert.equal(resultJson.taskId, info.taskId);
	assert.equal(resultJson.status, "exited");
	assert.equal(resultJson.exitCode, 0);
	assert.equal(resultJson.signal, null);
	assert.equal(resultJson.pid, info.pid);
	if (info.processStartTime !== undefined) assert.equal(resultJson.processStartTime, info.processStartTime);
	assert.equal(resultJson.startedAt, info.startedAt);
	assert.equal(typeof resultJson.endedAt, "number");
	assert.ok((resultJson.endedAt as number) >= info.startedAt);
	assert.ok((resultJson.endedAt as number) - info.startedAt >= 1000);
	assert.equal(resultJson.logPath, info.logPath);

	assert.equal(existsSync(marker), true);
	assert.equal(readFileSync(marker, "utf8"), "after\n");
	const logText = readFileSync(info.logPath, "utf8");
	assert.equal(logText, "begin\nend\n");
	assert.equal((statSync(info.logPath).mode & 0o777).toString(8), "600");
	assert.equal((statSync(info.resultPath).mode & 0o777).toString(8), "600");
	assert.equal((statSync(h.jobsDir).mode & 0o777).toString(8), "700");
	assert.equal(lstatSync(h.jobsDir).isSymbolicLink(), false);
	assert.equal(existsSync(join(h.jobsDir, `${info.taskId}.spec.json`)), false);
	assert.deepEqual(readdirSync(h.jobsDir).sort(), [`${info.taskId}.log`, `${info.taskId}.result.json`].sort());
	await waitPidGone(info.pid);
});

test("cancelling a pinned shell scan prevents spawn and leaves the target intact", async (t) => {
	if (!requireBwrap(t)) return;
	const h = makeHarness(t, { mode: "workflow" });
	for (let n = 0; n < 600; n++) writeFileSync(join(h.work, String(n)), "");
	const controller = new AbortController();
	let spawned = false;
	const context = contextFor(h, {
		signal: controller.signal,
		onPid: () => {
			spawned = true;
		},
	});
	setImmediate(() => controller.abort());
	const result = await h.bash.execute(context, { command: "printf changed > work/0" });
	assert.equal(result.isError, true);
	assert.equal((result.details as { stopReason?: string }).stopReason, "aborted");
	assert.equal(spawned, false);
	assert.equal(readFileSync(join(h.work, "0"), "utf8"), "");
});

test("detached workflow write root, writable project workspace and approved targets keep sandbox scope", async (t) => {
	if (!requireBwrap(t)) return;
	const workflow = makeHarness(t, { mode: "workflow" });
	const workflowResult = await workflow.bash.execute(contextFor(workflow, { detached: true }), {
		command:
			"printf 'wf\\n' > work/detached-wf.txt; (printf 'bad' > outside-wf.txt) 2>/dev/null || echo denied; printf 'wf-log\\n'",
	});
	assert.notEqual(workflowResult.isError, true, textOf(workflowResult));
	const workflowInfo = (workflowResult.details as { detachedInfo?: DetachedInfo }).detachedInfo;
	assert.ok(workflowInfo);
	trackKill(t, workflowInfo.pid);
	const workflowJson = await waitForResult(workflowInfo.resultPath);
	assert.equal(workflowJson.status, "exited");
	assert.equal(workflowJson.exitCode, 0);
	assert.equal(readFileSync(join(workflow.work, "detached-wf.txt"), "utf8"), "wf\n");
	assert.equal(existsSync(join(workflow.workspace, "outside-wf.txt")), false);
	const workflowLog = readFileSync(workflowInfo.logPath, "utf8");
	assert.equal(workflowLog, "denied\nwf-log\n");

	const mixed = makeHarness(t, { mode: "product" });
	mkdirSync(join(mixed.workspace, "PhysGo"), { recursive: true });
	writeFileSync(join(mixed.workspace, "PhysGo", "state.json"), "{}");
	mkdirSync(join(mixed.workspace, "state"));
	writeFileSync(join(mixed.workspace, "state", "state.json"), "{}");
	writeFileSync(
		join(mixed.workspace, "save.sh"),
		"set -e\nprintf updated > PhysGo/state.json\nmv state/state.json marker.txt\n",
	);
	const mixedResult = await mixed.bash.execute(contextFor(mixed, { detached: true }), {
		command: "bash save.sh",
	});
	assert.notEqual(mixedResult.isError, true, textOf(mixedResult));
	const mixedInfo = (mixedResult.details as { detachedInfo?: DetachedInfo }).detachedInfo;
	assert.ok(mixedInfo);
	trackKill(t, mixedInfo.pid);
	const mixedJson = await waitForResult(mixedInfo.resultPath);
	assert.equal(mixedJson.status, "exited");
	assert.equal(mixedJson.exitCode, 0);
	assert.equal(readFileSync(join(mixed.workspace, "PhysGo", "state.json"), "utf8"), "updated");
	assert.equal(readFileSync(join(mixed.workspace, "marker.txt"), "utf8"), "{}");
	assert.equal(existsSync(join(mixed.workspace, "state", "state.json")), false);
	assert.equal(readFileSync(mixedInfo.logPath, "utf8"), "");

	const approved = makeHarness(t);
	const approvedFile = join(approved.root, "approved.txt");
	writeFileSync(approvedFile, "original");
	const approvedResult = await approved.bash.execute(
		contextFor(approved, {
			detached: true,
			approvedTargets: [{ path: approvedFile, kind: "file" }],
		}),
		{ command: `printf 'updated' > '${approvedFile}'` },
	);
	assert.notEqual(approvedResult.isError, true, textOf(approvedResult));
	const approvedInfo = (approvedResult.details as { detachedInfo?: DetachedInfo }).detachedInfo;
	assert.ok(approvedInfo);
	trackKill(t, approvedInfo.pid);
	const approvedJson = await waitForResult(approvedInfo.resultPath);
	assert.equal(approvedJson.status, "exited");
	assert.equal(approvedJson.exitCode, 0);
	assert.equal(readFileSync(approvedFile, "utf8"), "updated");
});

test("detached supervisor handshake timeout and invalid handshake fail closed and clean up processes", async (t) => {
	// Handshake timeout kills a hanging supervisor and removes staged files.
	const hangRootFixture = makeHarness(t);
	const hangPidFile = join(hangRootFixture.root, "hang-supervisor.pid");
	const hangScript = join(hangRootFixture.root, "hang-supervisor.mjs");
	writeFileSync(
		hangScript,
		`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(hangPidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
	);
	const hangHarness = makeHarness(t, {
		detachedOptions: { supervisorPath: hangScript, handshakeTimeoutMs: 350 },
	});
	const hangStart = Date.now();
	const hangResult = await hangHarness.bash.execute(contextFor(hangHarness, { detached: true }), {
		command: "echo nope",
	});
	const hangElapsed = Date.now() - hangStart;
	assert.equal(hangResult.isError, true);
	assert.match(textOf(hangResult), /^BACKGROUND_DETACHED_UNAVAILABLE: detached supervisor handshake timed out/);
	assert.ok(hangElapsed < 2000, `handshake timeout took too long: ${hangElapsed}ms`);
	assert.equal(existsSync(hangPidFile), true);
	const hangPid = Number(readFileSync(hangPidFile, "utf8"));
	await waitPidGone(hangPid);
	assert.equal(existsSync(hangHarness.jobsDir), true);
	assert.deepEqual(readdirSync(hangHarness.jobsDir), []);

	// Invalid handshake kills both the supervisor and its die-with-parent bwrap child.
	const invalidRootFixture = makeHarness(t);
	const invalidPidFile = join(invalidRootFixture.root, "invalid-child.pid");
	const invalidSupervisorPidFile = join(invalidRootFixture.root, "invalid-supervisor.pid");
	const invalidScript = join(invalidRootFixture.root, "invalid-supervisor.mjs");
	writeFileSync(
		invalidScript,
		`import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(invalidSupervisorPidFile)}, String(process.pid));
const child = spawn("/usr/bin/bwrap", ["--ro-bind", "/", "/", "--die-with-parent", "--", "/bin/sleep", "30"], {
	detached: true,
	stdio: "ignore",
});
writeFileSync(${JSON.stringify(invalidPidFile)}, String(child.pid));
child.once("spawn", () => {
	try {
		process.send({ type: "started", pid: "not-a-number" });
	} catch {
		// parent already gone
	}
});
setInterval(() => {}, 1000);
`,
	);
	const invalidHarness = makeHarness(t, { detachedOptions: { supervisorPath: invalidScript } });
	const invalidResult = await invalidHarness.bash.execute(contextFor(invalidHarness, { detached: true }), {
		command: "echo nope",
	});
	assert.equal(invalidResult.isError, true);
	assert.match(
		textOf(invalidResult),
		/^BACKGROUND_DETACHED_UNAVAILABLE: detached supervisor returned an invalid handshake/,
	);
	const supervisorPid = Number(readFileSync(invalidSupervisorPidFile, "utf8"));
	const childPid = Number(readFileSync(invalidPidFile, "utf8"));
	await waitPidGone(supervisorPid);
	await waitPidGone(childPid);
	assert.deepEqual(readdirSync(invalidHarness.jobsDir), []);
});

test("detached process-group termination writes a killed result and leaves nothing running", async (t) => {
	if (!requireBwrap(t)) return;
	const h = makeHarness(t);
	const marker = join(h.workspace, "after-kill.txt");
	const started = await h.bash.execute(contextFor(h, { detached: true }), {
		command: `printf 'start\\n'; sleep 30; printf 'bad' > '${marker}'; printf 'end\\n'`,
	});
	assert.notEqual(started.isError, true, textOf(started));
	const info = (started.details as { detachedInfo?: DetachedInfo }).detachedInfo;
	assert.ok(info);
	trackKill(t, info.pid);
	await waitFor(() => existsSync(info.logPath) && readFileSync(info.logPath, "utf8").includes("start"), 3000);
	process.kill(-info.pid, "SIGTERM");
	const killedJson = await waitForResult(info.resultPath, 5000);
	assert.equal(killedJson.status, "killed");
	assert.equal(killedJson.signal, "SIGTERM");
	assert.equal(killedJson.exitCode, null);
	assert.equal(killedJson.pid, info.pid);
	assert.ok((killedJson.endedAt as number) >= (killedJson.startedAt as number));
	await waitPidGone(info.pid);
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(existsSync(marker), false);

	// The returned pid is also the bwrap process group leader; a positive SIGTERM
	// (as the default background manager sends) terminates the whole tree.
	const marker2 = join(h.workspace, "after-kill-2.txt");
	const started2 = await h.bash.execute(contextFor(h, { detached: true }), {
		command: `printf 'start2\\n'; sleep 30; printf 'bad' > '${marker2}'; printf 'end2\\n'`,
	});
	assert.notEqual(started2.isError, true, textOf(started2));
	const info2 = (started2.details as { detachedInfo?: DetachedInfo }).detachedInfo;
	assert.ok(info2);
	trackKill(t, info2.pid);
	await waitFor(() => existsSync(info2.logPath) && readFileSync(info2.logPath, "utf8").includes("start2"), 3000);
	process.kill(info2.pid, "SIGTERM");
	const killedJson2 = await waitForResult(info2.resultPath, 5000);
	assert.equal(killedJson2.status, "killed");
	assert.equal(killedJson2.signal, "SIGTERM");
	await waitPidGone(info2.pid);
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(existsSync(marker2), false);
});

test("detached nonzero exit writes a failed result with exit code and stop reason", async (t) => {
	if (!requireBwrap(t)) return;
	const h = makeHarness(t);
	const started = await h.bash.execute(contextFor(h, { detached: true }), {
		command: "printf 'problem\\n'; exit 7",
	});
	assert.notEqual(started.isError, true, textOf(started));
	const info = (started.details as { detachedInfo?: DetachedInfo }).detachedInfo;
	assert.ok(info);
	trackKill(t, info.pid);
	const result = await waitForResult(info.resultPath, 5000);
	assert.equal(result.status, "failed");
	assert.equal(result.exitCode, 7);
	assert.equal(result.signal, null);
	assert.equal(result.stopReason, "exit-nonzero");
	assert.equal(readFileSync(info.logPath, "utf8"), "problem\n");
});

test("detached supervisor writes a failed result and removes the spec when bwrap cannot spawn", async (t) => {
	const h = makeHarness(t);
	const taskId = "det-cccccccccccccccc";
	const paths = resolveDetachedTaskPaths(h.agentDir, taskId);
	writeFileSync(
		paths.specPath,
		JSON.stringify({
			version: 1,
			taskId,
			argv: ["/nonexistent/bwrap"],
			logPath: paths.logPath,
			resultPath: paths.resultPath,
			startedAt: Date.now(),
		}),
		{ mode: 0o600 },
	);
	chmodSync(paths.specPath, 0o600);
	const child = spawn(process.execPath, [DETACHED_SUPERVISOR_PATH, paths.specPath], {
		cwd: "/",
		env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
		stdio: "ignore",
	});
	const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code, signal) => resolve({ code, signal }));
	});
	assert.equal(exit.code, 1);
	assert.equal(existsSync(paths.specPath), false);
	const result = readJsonFile(paths.resultPath);
	assert.ok(result);
	assert.equal(result.version, 1);
	assert.equal(result.taskId, taskId);
	assert.equal(result.status, "failed");
	assert.equal(result.exitCode, null);
	assert.equal(result.signal, null);
	assert.equal(result.stopReason, "spawn-error");
	assert.equal(result.pid, null);
	assert.equal(result.logPath, paths.logPath);
	assert.equal(existsSync(paths.logPath), true);
	assert.equal((statSync(paths.logPath).mode & 0o777).toString(8), "600");
	assert.equal((statSync(paths.resultPath).mode & 0o777).toString(8), "600");
});
