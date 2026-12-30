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
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolResult } from "@physgo/contracts";
import type {
	HostProcessPort,
	ValidatedProcessInvocation,
} from "../../features/workflow/src/engine/contracts/connectors.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHost, type RuntimeHostOptions } from "../src/host.ts";

const READ = "workflow_read";
const APPLY = "workflow_apply";
const SSH_ACTIONS = [
	"status",
	"srvstatus",
	"read",
	"write",
	"upload",
	"download",
	"plan",
	"list_plans",
	"approve",
	"execute",
	"update_md",
	"readonly_script",
	"register_readonly_script",
	"revoke_readonly_script",
] as const;
const READ_ONLY_ACTIONS = ["status", "list_plans", "srvstatus", "read", "readonly_script"] as const;
const APPLY_ACTIONS = [
	"plan",
	"approve",
	"execute",
	"write",
	"upload",
	"download",
	"update_md",
	"register_readonly_script",
	"revoke_readonly_script",
] as const;

type Payload = Record<string, unknown>;
interface Envelope {
	readonly ok: boolean;
	readonly op: string;
	readonly outcome: string;
	readonly readOnly: boolean;
	readonly write?: true;
	readonly result?: unknown;
	readonly error?: { readonly code: string; readonly message: string };
}

type PortHandler = (invocation: ValidatedProcessInvocation, index: number) => unknown;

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

function envelope(result: ToolResult): Envelope {
	const value = result.details as Envelope | undefined;
	assert.ok(value, JSON.stringify(result).slice(0, 800));
	assert.equal(result.isError === true, !value.ok, JSON.stringify(result).slice(0, 800));
	return value;
}

function okRun(stdout = "mock-output\n") {
	return {
		ok: true as const,
		outcome: "read_only" as const,
		data: { code: 0, signal: null, stdout, stderr: "", truncated: false, durationMs: 1 },
	};
}

function unknownPortFailure(message = "synthetic ssh process failure") {
	return {
		ok: false as const,
		outcome: "unknown" as const,
		error: { code: "IO_FAILED" as const, message, details: { reason: "synthetic_process_failure" } },
	};
}

function createHostPort(initial: PortHandler) {
	const calls: ValidatedProcessInvocation[] = [];
	let handler = initial;
	const port: HostProcessPort & { readonly calls: ValidatedProcessInvocation[] } = {
		kind: "process",
		calls,
		async run(invocation) {
			calls.push({
				...invocation,
				argv: [...invocation.argv],
				env: { ...invocation.env },
			});
			return handler(invocation, calls.length - 1) as never;
		},
	};
	return {
		port,
		calls,
		setHandler(next: PortHandler) {
			handler = next;
		},
	};
}

interface SshHostFixture {
	readonly root: string;
	readonly cwd: string;
	readonly project: string;
	readonly agentDir: string;
	readonly configPath: string;
	readonly configFile: string;
	readonly port: ReturnType<typeof createHostPort>;
	readonly host: RuntimeHost;
	readonly state: { approvals: number; confirms: number; readonly confirmBodies: string[] };
	readConnectors(payload?: Payload): Promise<ToolResult>;
	applyConnector(payload: Payload): Promise<ToolResult>;
}

interface OpenHostOptions {
	readonly product?: boolean;
	readonly ssh?:
		| false
		| {
				readonly enabled?: boolean;
				readonly isolatedConfigPath?: string;
				readonly hostConfigured?: boolean;
				readonly targets?: readonly Payload[];
		  };
	readonly process?: HostProcessPort;
	readonly handler?: PortHandler;
}

async function openHost(t: TestContext, options: OpenHostOptions = {}): Promise<SshHostFixture> {
	const root = mkdtempSync(join(tmpdir(), "stage3-ssh-host-"));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const project = join(cwd, "project");
	const work = join(cwd, "work");
	const sshConfigDir = join(root, "ssh-config");
	for (const dir of [cwd, project, work, agentDir, homeDir, tmpDir, sshConfigDir]) mkdirSync(dir, { recursive: true });
	seedProject(project);
	mkdirSync(join(project, "uploads"), { recursive: true });
	writeFileSync(join(project, "uploads", "sample.txt"), "synthetic upload body\n");
	const configPath = join(sshConfigDir, "isolated_config");
	writeFileSync(configPath, "Host mock-lab\n  HostName 127.0.0.1\n  User phys\n");
	const ssh =
		options.ssh === false
			? undefined
			: {
					enabled: options.ssh?.enabled ?? true,
					isolatedConfigPath: options.ssh?.isolatedConfigPath ?? configPath,
					...(options.ssh?.hostConfigured !== undefined ? { hostConfigured: options.ssh.hostConfigured } : {}),
					targets: options.ssh?.targets ?? [
						{ alias: "lab", host: "mock.lab.example", user: "phys", port: 22, description: "synthetic target" },
					],
				};
	const configFile = join(agentDir, "workflow.json");
	writeFileSync(
		configFile,
		JSON.stringify({
			schemaVersion: 3,
			projectRoot: project,
			...(ssh !== undefined ? { connectors: { ssh } } : {}),
		}),
	);
	const port = createHostPort(options.handler ?? (() => okRun()));
	const state: { approvals: number; confirms: number; readonly confirmBodies: string[] } = {
		approvals: 0,
		confirms: 0,
		confirmBodies: [],
	};
	const hostOptions: RuntimeHostOptions = {
		productTools: options.product,
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir, PATH: "/usr/bin:/bin" },
		workflow: "local",
		workflowWriteRoot: work,
		workflowConnectorPorts: { process: options.process ?? port.port },
		session: { tools: [READ, APPLY] },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "synthetic ssh host fixture" }),
		approvalPort: {
			async requestApproval(request) {
				state.approvals += 1;
				if (options.product) {
					assert.match(request.body ?? "", /Preview digest:/);
					assert.match(
						request.overview ?? "",
						state.approvals === 1 ? /创建计划 · 上传文件/ : /批准计划 · 上传文件/,
					);
					assert.match(request.overview ?? "", /lab[\s\S]*uploads\/sample.txt[\s\S]*in\/sample.txt[\s\S]*备份/);
					assert.doesNotMatch(request.overview ?? "", /sha256|fingerprint|approvalMac/);
					return { requestId: request.requestId, status: "approved", scope: "session" };
				}
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				assert.equal(request.kind, APPLY);
				assert.match(request.body ?? "", /Preview digest:/);
				state.confirms += 1;
				state.confirmBodies.push(request.body ?? "");
				return { requestId: request.requestId, action: "approve" };
			},
		},
	};
	const host = await createRuntimeHost(hostOptions);
	t.after(async () => {
		try {
			await host.dispose();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	return {
		root,
		cwd,
		project,
		agentDir,
		configPath,
		configFile,
		port,
		host,
		state,
		readConnectors(payload: Payload = {}) {
			return host.runtime.executeTool(READ, {
				op: "inspect",
				payload: { target: "connectors", ...payload },
			});
		},
		applyConnector(payload: Payload) {
			return host.runtime.executeTool(APPLY, { op: "connector", payload: { connector: "ssh", ...payload } });
		},
	};
}

function planPath(project: string, planId: string): string {
	return join(project, "state", ".workflow", "connectors", "server-actions", `${planId}.json`);
}

function readPlan(project: string, planId: string): Record<string, unknown> {
	return JSON.parse(readFileSync(planPath(project, planId), "utf8")) as Record<string, unknown>;
}

function tailAfterAlias(argv: readonly string[], alias = "lab"): string[] {
	const index = argv.indexOf(alias);
	assert.ok(index >= 0, `alias ${alias} missing in argv ${argv.join(" ")}`);
	return argv.slice(index + 1);
}

test("host SSH inspect: summary reports availability/actions; srvstatus/read use fixed argv with no prompts and zero local writes", async (t) => {
	const h = await openHost(t);
	const before = snapshot(h.cwd);
	const local = envelope(await h.host.runtime.executeTool(READ, { op: "resume", payload: {} }));
	assert.equal(local.ok, true);
	assert.equal(h.port.calls.length, 0, "Resume must not poll SSH");
	const summary = envelope(await h.readConnectors());
	assert.equal(summary.ok, true);
	assert.equal(summary.outcome, "read_only");
	const data = summary.result as Record<string, any>;
	assert.equal(data.readOnly, true);
	assert.equal(data.connectors.ssh.enabled, true);
	assert.equal(data.connectors.ssh.portAvailable, true);
	assert.deepEqual(data.connectors.ssh.actions, [...SSH_ACTIONS]);
	assert.deepEqual(data.connectors.ssh.readOnlyActions, [...READ_ONLY_ACTIONS]);
	assert.deepEqual(data.connectors.ssh.applyActions, [...APPLY_ACTIONS]);
	assert.equal(data.connectors.ssh.targets[0].alias, "lab");
	assert.equal(data.connectors.ssh.readOnlyScripts.count, 0);
	assert.deepEqual(data.connectors.ssh.readOnlyScripts.entries, []);
	assert.equal(data.connectors.ssh.identityAssurance, "isolated-config-digest-bound");
	assert.equal(data.ports.process, true);
	assert.equal(data.ports.processDisabled, false);
	assert.equal(h.port.calls.length, 0);
	assert.equal(h.state.approvals, 0);
	assert.equal(h.state.confirms, 0);
	assert.deepEqual(snapshot(h.cwd), before);

	h.port.setHandler(() => okRun("mock srvstatus output\n"));
	const srvstatus = envelope(await h.readConnectors({ connector: "ssh", action: "srvstatus", alias: "lab" }));
	assert.equal(srvstatus.ok, true, JSON.stringify(srvstatus).slice(0, 800));
	assert.equal(srvstatus.outcome, "read_only");
	const srvData = srvstatus.result as Record<string, any>;
	assert.equal(srvData.content, "mock srvstatus output\n");
	assert.deepEqual(srvData.remoteArgv, ["bash", "~/srvstatus.sh"]);
	assert.deepEqual(srvData.args, []);
	assert.equal(srvData.mockOnly, true);
	assert.equal(srvData.transport, "host-process-port");
	assert.equal(h.port.calls.length, 1);
	const srvCall = h.port.calls[0];
	assert.equal(srvCall.binary, "ssh");
	assert.equal(srvCall.argv[0], "-F");
	assert.equal(srvCall.argv[1], h.configPath);
	assert.ok(srvCall.argv.includes("BatchMode=yes"));
	assert.ok(srvCall.argv.includes("StrictHostKeyChecking=yes"));
	assert.deepEqual(tailAfterAlias(srvCall.argv, "lab"), ["bash", "~/srvstatus.sh"]);
	assert.equal(srvCall.cwd, realpathSync(h.project));
	assert.equal(srvCall.env.LC_ALL, "C");
	assert.equal(srvCall.stdin, undefined);
	assert.equal(h.state.approvals, 0);
	assert.equal(h.state.confirms, 0);
	assert.deepEqual(snapshot(h.cwd), before);
	assert.equal(existsSync(join(h.project, "state", ".workflow", "connectors", "ssh-audit.jsonl")), false);

	h.port.setHandler(() => okRun("mock read content\n"));
	const read = envelope(
		await h.readConnectors({
			connector: "ssh",
			action: "read",
			alias: "lab",
			remotePath: "outputs/energy.dat",
			maxOutputBytes: 2048,
		}),
	);
	assert.equal(read.ok, true, JSON.stringify(read).slice(0, 800));
	const readData = read.result as Record<string, any>;
	assert.equal(readData.content, "mock read content\n");
	assert.deepEqual(readData.remoteArgv, ["cat", "--", "outputs/energy.dat"]);
	assert.equal(readData.mockOnly, true);
	assert.equal(h.port.calls.length, 2);
	const readCall = h.port.calls[1];
	assert.equal(readCall.binary, "ssh");
	assert.deepEqual(tailAfterAlias(readCall.argv, "lab"), ["cat", "--", "outputs/energy.dat"]);
	assert.equal(readCall.maxOutputBytes, 2048);
	assert.equal(readCall.stdin, undefined);
	assert.equal(h.state.approvals, 0);
	assert.equal(h.state.confirms, 0);
	assert.deepEqual(snapshot(h.cwd), before);

	const listed = envelope(await h.readConnectors({ connector: "ssh", action: "list_plans" }));
	assert.equal(listed.ok, true);
	assert.equal((listed.result as Record<string, any>).count, 0);
	const status = envelope(await h.readConnectors({ connector: "ssh", action: "status" }));
	assert.equal(status.ok, true);
	const statusData = status.result as Record<string, any>;
	assert.equal(statusData.name, "ssh");
	assert.equal(statusData.configEnabled, true);
	assert.equal(statusData.plans.count, 0);
	assert.equal(h.port.calls.length, 2);
	assert.equal(h.state.approvals, 0);
	assert.equal(h.state.confirms, 0);
	assert.deepEqual(snapshot(h.cwd), before);
});

test("host SSH read-only inspect rejects invalid alias/path/action with zero port calls and zero writes", async (t) => {
	const h = await openHost(t);
	const before = snapshot(h.cwd);
	const baselineApprovals = h.state.approvals;
	const baselineConfirms = h.state.confirms;
	async function rejected(payload: Payload, code: RegExp): Promise<Envelope> {
		const result = envelope(await h.readConnectors(payload));
		assert.equal(result.ok, false, JSON.stringify(result).slice(0, 800));
		assert.match(result.error?.code ?? "", code);
		assert.equal(h.port.calls.length, 0);
		assert.equal(h.state.approvals, baselineApprovals);
		assert.equal(h.state.confirms, baselineConfirms);
		assert.deepEqual(snapshot(h.cwd), before);
		return result;
	}
	await rejected({ connector: "ssh", action: "srvstatus", alias: "bad;id" }, /UNAUTHORIZED|INVALID_INPUT|PATH_DENIED/);
	await rejected({ connector: "ssh", action: "srvstatus", alias: "missing" }, /UNAUTHORIZED/);
	await rejected({ connector: "ssh", action: "read", alias: "lab", remotePath: "../secret" }, /PATH_DENIED/);
	await rejected({ connector: "ssh", action: "read", alias: "lab", remotePath: "/etc/passwd" }, /PATH_DENIED/);
	await rejected({ connector: "ssh", action: "read", alias: "lab", remotePath: "out;id" }, /PATH_DENIED/);
	await rejected({ connector: "ssh", action: "read", alias: "lab", remotePath: "a\\b" }, /PATH_DENIED/);
	await rejected({ connector: "ssh", action: "read", alias: "lab" }, /PATH_DENIED/);
	const applyThroughRead = await rejected(
		{ connector: "ssh", action: "upload", alias: "lab" },
		/UNAUTHORIZED|INVALID_INPUT/,
	);
	assert.match(applyThroughRead.error?.message ?? "", /use workflow_apply|not a read-only/i);
	await rejected({ connector: "ssh", action: "approve", planId: "sp-x" }, /UNAUTHORIZED|INVALID_INPUT/);
	await rejected({ connector: "ssh", action: "pwn", alias: "lab" }, /INVALID_INPUT/);
	await rejected({ action: "srvstatus", alias: "lab" }, /INVALID_INPUT/);
	await rejected({ connector: "git", action: "status" }, /DISABLED/);
	await rejected(
		{ connector: "ssh", action: "read", alias: "lab", remotePath: "ok/path.txt", maxOutputBytes: 0 },
		/INVALID_INPUT/,
	);
	await rejected(
		{ connector: "ssh", action: "read", alias: "lab", remotePath: "ok/path.txt", maxOutputBytes: 16_777_217 },
		/INVALID_INPUT/,
	);
});

test("host SSH upload flow requires separate plan, approve and execute confirmations with fixed argv", async (t) => {
	const h = await openHost(t, { handler: () => okRun("tee ok\n") });
	const baselineConfirms = h.state.confirms;
	const planResult = envelope(
		await h.applyConnector({
			action: "upload",
			alias: "lab",
			remotePath: "remote/out.txt",
			localPath: "uploads/sample.txt",
		}),
	);
	assert.equal(planResult.ok, true, JSON.stringify(planResult).slice(0, 800));
	assert.equal(planResult.op, "connector");
	assert.equal(planResult.outcome, "committed");
	assert.equal(planResult.write, true);
	const plan = planResult.result as Record<string, any>;
	assert.equal(plan.status, "planned");
	assert.equal(plan.action, "upload");
	assert.equal(plan.target, "lab");
	assert.equal(typeof plan.planId, "string");
	assert.match(plan.planDigest, /^sha256:[0-9a-f]{64}$/);
	assert.match(plan.receipt, /^sha256:[0-9a-f]{64}$/);
	assert.match(plan.fingerprint, /^sha256:[0-9a-f]{64}$/);
	assert.equal(plan.mockOnly, true);
	assert.equal(plan.transport, "host-process-port");
	assert.deepEqual(plan.remoteCommands, [["tee", "--", "remote/out.txt"]]);
	assert.equal(h.state.confirms, baselineConfirms + 1);
	assert.equal(h.port.calls.length, 0);
	assert.equal(readPlan(h.project, plan.planId).status, "planned");
	assert.equal(existsSync(planPath(h.project, plan.planId)), true);
	const uploadPlanBody = h.state.confirmBodies.at(-1) ?? "";
	assert.match(uploadPlanBody, /SSH upload plan preview/);
	assert.match(uploadPlanBody, /alias=lab host=mock\.lab\.example user=phys port=22/);
	assert.match(uploadPlanBody, /remotePath: remote\/out\.txt/);
	assert.match(uploadPlanBody, /localPath: uploads\/sample\.txt/);
	assert.ok(uploadPlanBody.includes('[["tee","--","remote/out.txt"]]'));
	assert.match(uploadPlanBody, /overwrite\/backup\/prune:/);

	const beforeRead = snapshot(h.cwd);
	const listed = envelope(await h.readConnectors({ connector: "ssh", action: "list_plans", alias: "lab" }));
	assert.equal(listed.ok, true);
	const listedData = listed.result as Record<string, any>;
	assert.equal(listedData.count, 1);
	assert.equal(listedData.plans[0].id, plan.planId);
	assert.equal(listedData.plans[0].status, "planned");
	assert.equal(listedData.plans[0].planDigest, plan.planDigest);
	assert.equal(h.state.confirms, baselineConfirms + 1);
	assert.equal(h.port.calls.length, 0);
	assert.deepEqual(snapshot(h.cwd), beforeRead);

	const approveResult = envelope(
		await h.applyConnector({ action: "approve", planId: plan.planId, planDigest: plan.planDigest }),
	);
	assert.equal(approveResult.ok, true, JSON.stringify(approveResult).slice(0, 800));
	assert.equal(approveResult.outcome, "committed");
	const approved = approveResult.result as Record<string, any>;
	assert.equal(approved.status, "approved");
	assert.equal(approved.planDigest, plan.planDigest);
	assert.equal(approved.fingerprint, plan.fingerprint);
	assert.equal(approved.receipt, plan.receipt);
	assert.equal(h.state.confirms, baselineConfirms + 2);
	assert.equal(h.port.calls.length, 0);
	assert.equal(readPlan(h.project, plan.planId).status, "approved");
	const uploadApproveBody = h.state.confirmBodies.at(-1) ?? "";
	assert.ok(uploadApproveBody.includes(`planId: ${plan.planId}`));
	assert.ok(uploadApproveBody.includes("alias: lab"));
	assert.ok(uploadApproveBody.includes("host: mock.lab.example"));
	assert.ok(uploadApproveBody.includes("alias=lab host=mock.lab.example user=phys port=22"));
	assert.ok(uploadApproveBody.includes("remotePath: remote/out.txt"));
	assert.ok(uploadApproveBody.includes("localPath: uploads/sample.txt"));
	assert.ok(uploadApproveBody.includes(`contentHash: ${sha256("synthetic upload body\n")}`));
	assert.ok(uploadApproveBody.includes("contentLength: 22"));
	assert.equal(uploadApproveBody.match(/SSH plan confirmation/g)?.length, 1);
	assert.ok(uploadApproveBody.includes("commands: ssh lab tee -- remote/out.txt"));
	assert.ok(uploadApproveBody.includes('remoteCommands: [["tee","--","remote/out.txt"]]'));
	assert.ok(uploadApproveBody.includes(`planDigest: ${plan.planDigest}`));
	assert.ok(uploadApproveBody.includes(`fingerprint: ${plan.fingerprint}`));
	assert.ok(uploadApproveBody.includes("status: planned"));
	assert.match(uploadApproveBody, /backupAndOverwriteRisk:/);

	const executeResult = envelope(
		await h.applyConnector({
			action: "execute",
			planId: plan.planId,
			planDigest: plan.planDigest,
			receipt: plan.receipt,
		}),
	);
	assert.equal(executeResult.ok, true, JSON.stringify(executeResult).slice(0, 800));
	assert.equal(executeResult.outcome, "committed");
	const executed = executeResult.result as Record<string, any>;
	assert.equal(executed.status, "executed");
	assert.equal(executed.planId, plan.planId);
	assert.equal(h.state.confirms, baselineConfirms + 3);
	assert.equal(h.port.calls.length, 2);
	const backupCall = h.port.calls[0];
	assert.equal(backupCall.binary, "ssh");
	assert.deepEqual(tailAfterAlias(backupCall.argv, "lab"), [
		"cp",
		"-p",
		"--",
		"remote/out.txt",
		`remote/out.txt.physgo-bak-${plan.planId}`,
	]);
	const call = h.port.calls[1];
	assert.equal(call.binary, "ssh");
	assert.deepEqual(tailAfterAlias(call.argv, "lab"), ["tee", "--", "remote/out.txt"]);
	assert.equal(call.stdin, "synthetic upload body\n");
	assert.equal(readPlan(h.project, plan.planId).status, "executed");
	const uploadExecuteBody = h.state.confirmBodies.at(-1) ?? "";
	assert.ok(uploadExecuteBody.includes(`planId: ${plan.planId}`));
	assert.ok(uploadExecuteBody.includes("status: approved"));
	assert.ok(uploadExecuteBody.includes(`planDigest: ${plan.planDigest}`));
	assert.ok(uploadExecuteBody.includes(`fingerprint: ${plan.fingerprint}`));
	assert.ok(uploadExecuteBody.includes(`receipt: ${plan.receipt}`));
	assert.ok(uploadExecuteBody.includes("commands: ssh lab tee -- remote/out.txt"));
	assert.ok(uploadExecuteBody.includes("backupRemotePath: remote/out.txt.physgo-bak-"));
	assert.match(uploadExecuteBody, /backupAndOverwriteRisk:/);

	const beforeDuplicate = snapshot(h.cwd);
	const duplicateApprove = envelope(
		await h.applyConnector({ action: "approve", planId: plan.planId, planDigest: plan.planDigest }),
	);
	assert.equal(duplicateApprove.ok, false);
	assert.match(duplicateApprove.error?.code ?? "", /CONFLICT/);
	assert.equal(h.state.confirms, baselineConfirms + 3);
	assert.equal(h.port.calls.length, 2);
	assert.deepEqual(snapshot(h.cwd), beforeDuplicate);
	const duplicateExecute = envelope(
		await h.applyConnector({
			action: "execute",
			planId: plan.planId,
			planDigest: plan.planDigest,
			receipt: plan.receipt,
		}),
	);
	assert.equal(duplicateExecute.ok, false);
	assert.match(duplicateExecute.error?.code ?? "", /CONFLICT/);
	assert.equal(h.state.confirms, baselineConfirms + 3);
	assert.equal(h.port.calls.length, 2);
	assert.deepEqual(snapshot(h.cwd), beforeDuplicate);
});

test("host SSH write plan approves/executes via ledger fallback and rejects digest/receipt/content drift", async (t) => {
	const h = await openHost(t, { handler: () => okRun() });
	const baselineConfirms = h.state.confirms;
	const planResult = envelope(
		await h.applyConnector({
			action: "write",
			alias: "lab",
			remotePath: "remote/note.txt",
			content: "hello world\n",
		}),
	);
	assert.equal(planResult.ok, true, JSON.stringify(planResult).slice(0, 800));
	const plan = planResult.result as Record<string, any>;
	assert.equal(plan.status, "planned");
	assert.equal(plan.action, "write");
	assert.equal(h.state.confirms, baselineConfirms + 1);
	assert.equal(h.port.calls.length, 0);
	const writePlanBody = h.state.confirmBodies.at(-1) ?? "";
	assert.match(writePlanBody, /SSH write plan preview/);
	assert.match(writePlanBody, /alias=lab host=mock\.lab\.example user=phys port=22/);
	assert.ok(writePlanBody.includes("remotePath: remote/note.txt"));
	assert.ok(writePlanBody.includes(`contentHash: ${sha256("hello world\n")}`));
	assert.ok(writePlanBody.includes("contentLength: 12"));
	assert.match(writePlanBody, /overwrite\/backup\/prune:/);

	const beforeWrong = snapshot(h.cwd);
	const wrongDigestApprove = envelope(
		await h.applyConnector({
			action: "approve",
			planId: plan.planId,
			planDigest: `sha256:${"f".repeat(64)}`,
		}),
	);
	assert.equal(wrongDigestApprove.ok, false);
	assert.match(wrongDigestApprove.error?.code ?? "", /CONFLICT/);
	assert.equal(h.state.confirms, baselineConfirms + 1);
	assert.equal(h.port.calls.length, 0);
	assert.deepEqual(snapshot(h.cwd), beforeWrong);

	const approveResult = envelope(await h.applyConnector({ action: "approve", planId: plan.planId }));
	assert.equal(approveResult.ok, true, JSON.stringify(approveResult).slice(0, 800));
	const approved = approveResult.result as Record<string, any>;
	assert.equal(approved.status, "approved");
	assert.equal(approved.planDigest, plan.planDigest);
	assert.equal(h.state.confirms, baselineConfirms + 2);
	assert.equal(h.port.calls.length, 0);
	const writeApproveBody = h.state.confirmBodies.at(-1) ?? "";
	assert.ok(writeApproveBody.includes(`planId: ${plan.planId}`));
	assert.ok(writeApproveBody.includes("status: planned"));
	assert.ok(writeApproveBody.includes("alias: lab"));
	assert.ok(writeApproveBody.includes("host: mock.lab.example"));
	assert.ok(writeApproveBody.includes("remotePath: remote/note.txt"));
	assert.ok(writeApproveBody.includes(`contentHash: ${sha256("hello world\n")}`));
	assert.ok(writeApproveBody.includes("contentLength: 12"));
	assert.ok(writeApproveBody.includes("commands: ssh lab tee -- remote/note.txt"));
	assert.ok(writeApproveBody.includes('remoteCommands: [["tee","--","remote/note.txt"]]'));
	assert.ok(writeApproveBody.includes(`planDigest: ${plan.planDigest}`));
	assert.ok(writeApproveBody.includes(`fingerprint: ${plan.fingerprint}`));
	assert.match(writeApproveBody, /backupAndOverwriteRisk:/);

	const beforeExecute = snapshot(h.cwd);
	const missingReceipt = envelope(await h.applyConnector({ action: "execute", planId: plan.planId }));
	assert.equal(missingReceipt.ok, false);
	assert.match(missingReceipt.error?.code ?? "", /INVALID_INPUT/);
	assert.equal(h.state.confirms, baselineConfirms + 2);
	assert.equal(h.port.calls.length, 0);
	assert.deepEqual(snapshot(h.cwd), beforeExecute);

	const wrongReceipt = envelope(
		await h.applyConnector({
			action: "execute",
			planId: plan.planId,
			receipt: `sha256:${"0".repeat(64)}`,
		}),
	);
	assert.equal(wrongReceipt.ok, false);
	assert.match(wrongReceipt.error?.code ?? "", /CONFLICT/);
	assert.equal(h.state.confirms, baselineConfirms + 2);
	assert.equal(h.port.calls.length, 0);
	assert.deepEqual(snapshot(h.cwd), beforeExecute);

	const wrongContent = envelope(
		await h.applyConnector({
			action: "execute",
			planId: plan.planId,
			receipt: plan.receipt,
			content: "tampered content\n",
		}),
	);
	assert.equal(wrongContent.ok, false);
	assert.match(wrongContent.error?.code ?? "", /CONFLICT/);
	assert.equal(h.state.confirms, baselineConfirms + 3);
	assert.equal(h.port.calls.length, 0);
	assert.deepEqual(snapshot(h.cwd), beforeExecute);

	const executeResult = envelope(
		await h.applyConnector({
			action: "execute",
			planId: plan.planId,
			receipt: plan.receipt,
			content: "hello world\n",
		}),
	);
	assert.equal(executeResult.ok, true, JSON.stringify(executeResult).slice(0, 800));
	assert.equal(h.state.confirms, baselineConfirms + 4);
	assert.equal(h.port.calls.length, 2);
	const writeBackupCall = h.port.calls[0];
	assert.deepEqual(tailAfterAlias(writeBackupCall.argv, "lab"), [
		"cp",
		"-p",
		"--",
		"remote/note.txt",
		`remote/note.txt.physgo-bak-${plan.planId}`,
	]);
	const call = h.port.calls[1];
	assert.deepEqual(tailAfterAlias(call.argv, "lab"), ["tee", "--", "remote/note.txt"]);
	assert.equal(call.stdin, "hello world\n");
	const writeExecuteBody = h.state.confirmBodies.at(-1) ?? "";
	assert.ok(writeExecuteBody.includes(`planId: ${plan.planId}`));
	assert.ok(writeExecuteBody.includes("status: approved"));
	assert.ok(writeExecuteBody.includes(`contentHash: ${sha256("hello world\n")}`));
	assert.ok(writeExecuteBody.includes("contentLength: 12"));
	assert.ok(writeExecuteBody.includes(`planDigest: ${plan.planDigest}`));
	assert.ok(writeExecuteBody.includes(`fingerprint: ${plan.fingerprint}`));
	assert.ok(writeExecuteBody.includes(`receipt: ${plan.receipt}`));
	assert.match(writeExecuteBody, /backupAndOverwriteRisk:/);
});

test("host SSH execute planning, download and managed SERVERS.md update work through fixed wrappers", async (t) => {
	const h = await openHost(t, { handler: () => okRun("mock wrapper output\n") });
	const baselineConfirms = h.state.confirms;
	const beforeAction = () => snapshot(h.cwd);

	// Generic plan action for a fixed execute command.
	const execPlan = envelope(
		await h.applyConnector({
			action: "plan",
			planAction: "execute",
			alias: "lab",
			commands: [["echo", "ok"]],
		}),
	);
	assert.equal(execPlan.ok, true, JSON.stringify(execPlan).slice(0, 800));
	const execPlanData = execPlan.result as Record<string, any>;
	assert.equal(execPlanData.action, "execute");
	assert.equal(execPlanData.status, "planned");
	assert.equal(h.state.confirms, baselineConfirms + 1);
	const execPlanBody = h.state.confirmBodies.at(-1) ?? "";
	assert.match(execPlanBody, /SSH execute plan preview/);
	assert.ok(execPlanBody.includes("commands: ssh lab echo ok"));
	assert.ok(execPlanBody.includes('remoteCommands: [["echo","ok"]]'));
	assert.equal(envelope(await h.applyConnector({ action: "approve", planId: execPlanData.planId })).ok, true);
	assert.equal(h.state.confirms, baselineConfirms + 2);
	const execApproveBody = h.state.confirmBodies.at(-1) ?? "";
	assert.ok(execApproveBody.includes(`planDigest: ${execPlanData.planDigest}`));
	assert.ok(execApproveBody.includes(`fingerprint: ${execPlanData.fingerprint}`));
	assert.ok(execApproveBody.includes("commands: ssh lab echo ok"));
	assert.ok(execApproveBody.includes("status: planned"));
	const execRun = envelope(
		await h.applyConnector({ action: "execute", planId: execPlanData.planId, receipt: execPlanData.receipt }),
	);
	assert.equal(execRun.ok, true, JSON.stringify(execRun).slice(0, 800));
	assert.equal(h.state.confirms, baselineConfirms + 3);
	assert.equal(h.port.calls.length, 1);
	assert.deepEqual(tailAfterAlias(h.port.calls[0].argv, "lab"), ["echo", "ok"]);
	const execRunBody = h.state.confirmBodies.at(-1) ?? "";
	assert.ok(execRunBody.includes("status: approved"));
	assert.ok(execRunBody.includes(`planDigest: ${execPlanData.planDigest}`));
	assert.ok(execRunBody.includes(`receipt: ${execPlanData.receipt}`));
	assert.ok(execRunBody.includes("commands: ssh lab echo ok"));

	// Download plan -> approve -> execute writes the approved local path.
	const downloadPlan = envelope(
		await h.applyConnector({
			action: "download",
			alias: "lab",
			remotePath: "outputs/data.txt",
			localPath: "downloads/data.txt",
		}),
	);
	assert.equal(downloadPlan.ok, true, JSON.stringify(downloadPlan).slice(0, 800));
	const downloadPlanData = downloadPlan.result as Record<string, any>;
	assert.equal(downloadPlanData.action, "download");
	assert.equal(downloadPlanData.status, "planned");
	assert.equal(h.state.confirms, baselineConfirms + 4);
	const downloadPlanBody = h.state.confirmBodies.at(-1) ?? "";
	assert.ok(downloadPlanBody.includes("remotePath: outputs/data.txt"));
	assert.ok(downloadPlanBody.includes("localPath: downloads/data.txt"));
	assert.ok(downloadPlanBody.includes("commands: ssh lab cat -- outputs/data.txt"));
	assert.match(downloadPlanBody, /overwrite\/backup\/prune:/);
	assert.equal(envelope(await h.applyConnector({ action: "approve", planId: downloadPlanData.planId })).ok, true);
	const downloadRun = envelope(
		await h.applyConnector({ action: "execute", planId: downloadPlanData.planId, receipt: downloadPlanData.receipt }),
	);
	assert.equal(downloadRun.ok, true, JSON.stringify(downloadRun).slice(0, 800));
	const downloadData = downloadRun.result as Record<string, any>;
	assert.equal(downloadData.status, "executed");
	assert.equal(downloadData.downloaded.path, "downloads/data.txt");
	assert.equal(h.port.calls.length, 2);
	assert.deepEqual(tailAfterAlias(h.port.calls[1].argv, "lab"), ["cat", "--", "outputs/data.txt"]);
	assert.equal(readFileSync(join(h.project, "downloads", "data.txt"), "utf8"), "mock wrapper output\n");
	assert.equal(h.state.confirms, baselineConfirms + 6);
	const downloadRunBody = h.state.confirmBodies.at(-1) ?? "";
	assert.ok(downloadRunBody.includes("status: approved"));
	assert.ok(downloadRunBody.includes("localPath: downloads/data.txt"));
	assert.ok(downloadRunBody.includes(`planDigest: ${downloadPlanData.planDigest}`));

	// Managed SERVERS.md update.
	const serversContent = [
		"# SERVERS",
		"<!-- wf:managed:start lab -->",
		"- lab: mocked only",
		"<!-- wf:managed:end lab -->",
		"",
	].join("\n");
	const updatePlan = envelope(
		await h.applyConnector({
			action: "update_md",
			alias: "lab",
			remotePath: "SERVERS.md",
			content: serversContent,
			managedSection: "lab",
		}),
	);
	assert.equal(updatePlan.ok, true, JSON.stringify(updatePlan).slice(0, 800));
	const updatePlanData = updatePlan.result as Record<string, any>;
	assert.equal(updatePlanData.action, "update_md");
	assert.equal(updatePlanData.status, "planned");
	const updatePlanBody = h.state.confirmBodies.at(-1) ?? "";
	assert.ok(updatePlanBody.includes("remotePath: SERVERS.md"));
	assert.ok(updatePlanBody.includes(`contentHash: ${sha256(serversContent)}`));
	assert.ok(updatePlanBody.includes(`contentLength: ${Buffer.byteLength(serversContent, "utf8")}`));
	assert.ok(updatePlanBody.includes("commands: ssh lab tee -- SERVERS.md"));
	assert.equal(envelope(await h.applyConnector({ action: "approve", planId: updatePlanData.planId })).ok, true);
	const updateApproveBody = h.state.confirmBodies.at(-1) ?? "";
	assert.ok(updateApproveBody.includes(`contentHash: ${sha256(serversContent)}`));
	assert.ok(updateApproveBody.includes(`contentLength: ${Buffer.byteLength(serversContent, "utf8")}`));
	assert.ok(updateApproveBody.includes(`planDigest: ${updatePlanData.planDigest}`));
	assert.ok(updateApproveBody.includes(`fingerprint: ${updatePlanData.fingerprint}`));
	assert.ok(updateApproveBody.includes("status: planned"));
	const updateRun = envelope(
		await h.applyConnector({
			action: "execute",
			planId: updatePlanData.planId,
			receipt: updatePlanData.receipt,
			content: serversContent,
		}),
	);
	assert.equal(updateRun.ok, true, JSON.stringify(updateRun).slice(0, 800));
	assert.equal(h.port.calls.length, 6);
	const updateBackupCall = h.port.calls[2];
	assert.deepEqual(tailAfterAlias(updateBackupCall.argv, "lab"), [
		"cp",
		"-p",
		"--",
		"SERVERS.md",
		`SERVERS.md.physgo-bak-${updatePlanData.planId}`,
	]);
	const updateCall = h.port.calls[5];
	assert.deepEqual(tailAfterAlias(updateCall.argv, "lab"), ["tee", "--", "SERVERS.md"]);
	assert.ok(updateCall.stdin?.startsWith("mock wrapper output\n"));
	assert.ok(updateCall.stdin?.includes("<!-- wf:managed:start lab -->"));
	assert.equal(h.state.confirms, baselineConfirms + 9);
	const updateRunBody = h.state.confirmBodies.at(-1) ?? "";
	assert.ok(updateRunBody.includes("status: approved"));
	assert.ok(updateRunBody.includes(`planDigest: ${updatePlanData.planDigest}`));
	assert.ok(updateRunBody.includes("commands: ssh lab tee -- SERVERS.md"));
	assert.ok(updateRunBody.includes('remoteCommands: [["tee","--","SERVERS.md"]]'));

	// Invalid planAction / missing commands fail closed before confirmation.
	const beforeInvalid = beforeAction();
	const confirmsBeforeInvalid = h.state.confirms;
	for (const payload of [
		{ action: "plan", planAction: "approve", alias: "lab" },
		{ action: "plan", planAction: "execute", alias: "lab" },
		{ action: "plan", planAction: "status", alias: "lab" },
	] as const) {
		const rejected = envelope(await h.applyConnector(payload));
		assert.equal(rejected.ok, false);
		assert.match(rejected.error?.code ?? "", /INVALID_INPUT|DISABLED/);
	}
	assert.equal(h.state.confirms, confirmsBeforeInvalid);
	assert.equal(h.port.calls.length, 6);
	assert.deepEqual(snapshot(h.cwd), beforeInvalid);
});

test("host SSH process failure records unknown without retry and keeps read-only inspection available", async (t) => {
	const h = await openHost(t, { handler: () => okRun() });
	const planResult = envelope(
		await h.applyConnector({
			action: "upload",
			alias: "lab",
			remotePath: "remote/fail.txt",
			localPath: "uploads/sample.txt",
		}),
	);
	assert.equal(planResult.ok, true);
	const plan = planResult.result as Record<string, any>;
	assert.equal(envelope(await h.applyConnector({ action: "approve", planId: plan.planId })).ok, true);
	const confirmsBeforeExecute = h.state.confirms;
	h.port.setHandler(() => unknownPortFailure());
	const failed = envelope(
		await h.applyConnector({
			action: "execute",
			planId: plan.planId,
			planDigest: plan.planDigest,
			receipt: plan.receipt,
		}),
	);
	assert.equal(failed.ok, false);
	assert.equal(failed.outcome, "unknown");
	assert.equal(failed.error?.code, "IO_FAILED");
	assert.match(failed.error?.message ?? "", /no automatic retry/);
	assert.equal(h.state.confirms, confirmsBeforeExecute + 1);
	assert.equal(h.port.calls.length, 1);
	assert.deepEqual(tailAfterAlias(h.port.calls[0].argv, "lab"), [
		"cp",
		"-p",
		"--",
		"remote/fail.txt",
		`remote/fail.txt.physgo-bak-${plan.planId}`,
	]);
	const record = readPlan(h.project, plan.planId);
	assert.equal(record.status, "unknown");
	assert.match(String(record.result ?? ""), /unknown on lab/);

	h.port.setHandler(() => okRun("mock status read\n"));
	const beforeRead = snapshot(h.cwd);
	const confirmsBeforeRead = h.state.confirms;
	const listed = envelope(
		await h.readConnectors({ connector: "ssh", action: "list_plans", alias: "lab", status: "unknown" }),
	);
	assert.equal(listed.ok, true);
	const listedData = listed.result as Record<string, any>;
	assert.equal(listedData.count, 1);
	assert.equal(listedData.plans[0].id, plan.planId);
	const status = envelope(await h.readConnectors({ connector: "ssh", action: "status", alias: "lab" }));
	assert.equal(status.ok, true);
	const statusData = status.result as Record<string, any>;
	assert.equal(statusData.configEnabled, true);
	assert.equal(statusData.portAvailable, true);
	assert.equal(statusData.plans.count, 1);
	assert.equal(statusData.plans.items[0].status, "unknown");
	assert.equal(statusData.mockOnly, true);
	const read = envelope(
		await h.readConnectors({ connector: "ssh", action: "read", alias: "lab", remotePath: "logs/status.txt" }),
	);
	assert.equal(read.ok, true);
	assert.equal((read.result as Record<string, any>).content, "mock status read\n");
	assert.equal(h.port.calls.length, 2);
	assert.equal(h.state.confirms, confirmsBeforeRead);
	assert.deepEqual(snapshot(h.cwd), beforeRead);

	const retry = envelope(
		await h.applyConnector({
			action: "execute",
			planId: plan.planId,
			planDigest: plan.planDigest,
			receipt: plan.receipt,
		}),
	);
	assert.equal(retry.ok, false);
	assert.match(retry.error?.code ?? "", /CONFLICT/);
	assert.equal(h.state.confirms, confirmsBeforeRead);
	assert.equal(h.port.calls.length, 2);
	assert.deepEqual(snapshot(h.cwd), beforeRead);
});

test("host SSH identity/config drift between approve and execute is rejected by engine fingerprint binding", async (t) => {
	const h = await openHost(t, { handler: () => okRun() });
	const planResult = envelope(
		await h.applyConnector({
			action: "upload",
			alias: "lab",
			remotePath: "remote/drift.txt",
			localPath: "uploads/sample.txt",
		}),
	);
	assert.equal(planResult.ok, true);
	const plan = planResult.result as Record<string, any>;
	assert.equal(envelope(await h.applyConnector({ action: "approve", planId: plan.planId })).ok, true);
	const beforeDrift = snapshot(h.cwd);
	const confirmsBeforeDrift = h.state.confirms;
	writeFileSync(h.configPath, `${readFileSync(h.configPath, "utf8")}\n# changed identity config\n`);
	const drifted = envelope(
		await h.applyConnector({
			action: "execute",
			planId: plan.planId,
			planDigest: plan.planDigest,
			receipt: plan.receipt,
		}),
	);
	assert.equal(drifted.ok, false);
	assert.match(drifted.error?.code ?? "", /CONFLICT/);
	assert.match(drifted.error?.message ?? "", /fingerprint changed|re-plan/i);
	assert.equal(h.port.calls.length, 0);
	assert.equal(h.state.confirms, confirmsBeforeDrift + 1);
	assert.deepEqual(snapshot(h.cwd), beforeDrift);
	assert.equal(readPlan(h.project, plan.planId).status, "approved");

	// A second plan catches target identity drift via workflow.json host change.
	const plan2Result = envelope(
		await h.applyConnector({
			action: "write",
			alias: "lab",
			remotePath: "remote/drift2.txt",
			content: "body\n",
		}),
	);
	assert.equal(plan2Result.ok, true, JSON.stringify(plan2Result).slice(0, 800));
	const plan2 = plan2Result.result as Record<string, any>;
	assert.equal(envelope(await h.applyConnector({ action: "approve", planId: plan2.planId })).ok, true);
	const beforeDrift2 = snapshot(h.cwd);
	const config = JSON.parse(readFileSync(h.configFile, "utf8")) as Record<string, any>;
	config.connectors.ssh.targets = [{ alias: "lab", host: "changed.lab.example", user: "phys", port: 22 }];
	writeFileSync(h.configFile, JSON.stringify(config));
	const drifted2 = envelope(
		await h.applyConnector({
			action: "execute",
			planId: plan2.planId,
			receipt: plan2.receipt,
			content: "body\n",
		}),
	);
	assert.equal(drifted2.ok, false);
	assert.match(drifted2.error?.code ?? "", /CONFLICT/);
	// Host config identity is rechecked before apply; either the host guard or the
	// engine fingerprint binding must fail closed with zero calls and zero writes.
	assert.match(
		drifted2.error?.message ?? "",
		/fingerprint changed|re-plan|Session, project or permission scope changed/i,
	);
	assert.equal(h.port.calls.length, 0);
	assert.deepEqual(snapshot(h.cwd), beforeDrift2);
});

test("host SSH defaults disabled, missing/disabled port and overleaf/git/unknown connector actions fail closed", async (t) => {
	// Default config with ssh disabled but host process port available.
	const disabledConfig = await openHost(t, { ssh: false });
	const beforeDisabled = snapshot(disabledConfig.cwd);
	const summary = envelope(await disabledConfig.readConnectors());
	assert.equal(summary.ok, true);
	const summaryData = summary.result as Record<string, any>;
	assert.equal(summaryData.connectors.ssh.enabled, false);
	assert.equal(summaryData.connectors.ssh.portAvailable, true);
	assert.deepEqual(summaryData.connectors.ssh.actions, [...SSH_ACTIONS]);
	const baselineConfirms = disabledConfig.state.confirms;
	const inspectDenied = envelope(
		await disabledConfig.readConnectors({ connector: "ssh", action: "srvstatus", alias: "lab" }),
	);
	assert.equal(inspectDenied.ok, false);
	assert.match(inspectDenied.error?.code ?? "", /DISABLED/);
	for (const payload of [
		{ action: "upload", alias: "lab", remotePath: "remote/x.txt", localPath: "uploads/sample.txt" },
		{ action: "plan", planAction: "execute", alias: "lab", commands: [["echo", "no"]] },
	] as const) {
		const denied = envelope(await disabledConfig.applyConnector(payload));
		assert.equal(denied.ok, false);
		assert.match(denied.error?.code ?? "", /DISABLED/);
	}
	assert.equal(disabledConfig.port.calls.length, 0);
	assert.equal(disabledConfig.state.confirms, baselineConfirms);
	assert.deepEqual(snapshot(disabledConfig.cwd), beforeDisabled);

	// SSH enabled config but explicit disabled process port.
	let disabledPortRuns = 0;
	const disabledPort: HostProcessPort = {
		kind: "process",
		disabled: true,
		async run() {
			disabledPortRuns += 1;
			return unknownPortFailure("disabled port must not run") as never;
		},
	};
	const disabledPortHost = await openHost(t, { process: disabledPort });
	const beforePort = snapshot(disabledPortHost.cwd);
	const portSummary = envelope(await disabledPortHost.readConnectors());
	assert.equal(portSummary.ok, true);
	const portSummaryData = portSummary.result as Record<string, any>;
	assert.equal(portSummaryData.connectors.ssh.enabled, false);
	assert.equal(portSummaryData.connectors.ssh.portAvailable, false);
	assert.equal(portSummaryData.ports.processDisabled, true);
	assert.deepEqual(portSummaryData.connectors.ssh.actions, [...SSH_ACTIONS]);
	const confirmsBeforePort = disabledPortHost.state.confirms;
	const portInspectDenied = envelope(
		await disabledPortHost.readConnectors({ connector: "ssh", action: "srvstatus", alias: "lab" }),
	);
	assert.equal(portInspectDenied.ok, false);
	assert.match(portInspectDenied.error?.code ?? "", /DISABLED/);
	const portApplyDenied = envelope(
		await disabledPortHost.applyConnector({
			action: "upload",
			alias: "lab",
			remotePath: "remote/x.txt",
			localPath: "uploads/sample.txt",
		}),
	);
	assert.equal(portApplyDenied.ok, false);
	assert.match(portApplyDenied.error?.code ?? "", /DISABLED/);
	assert.equal(disabledPortRuns, 0);
	assert.equal(disabledPortHost.state.confirms, confirmsBeforePort);
	assert.deepEqual(snapshot(disabledPortHost.cwd), beforePort);

	// Overleaf/git/unknown/read-via-apply all fail closed before confirmation.
	const h = await openHost(t);
	const before = snapshot(h.cwd);
	const confirmsBefore = h.state.confirms;
	const overleaf = envelope(await h.applyConnector({ connector: "overleaf", action: "bind" }));
	assert.equal(overleaf.ok, false);
	assert.equal(overleaf.error?.code, "INVALID_INPUT");
	assert.match(overleaf.error?.message ?? "", /projectId/i);
	const overleafStatusViaApply = envelope(await h.applyConnector({ connector: "overleaf", action: "status" }));
	assert.equal(overleafStatusViaApply.ok, false);
	assert.match(overleafStatusViaApply.error?.code ?? "", /DISABLED|INVALID_INPUT/);
	const git = envelope(await h.applyConnector({ connector: "git", action: "status" }));
	assert.equal(git.ok, false);
	assert.match(git.error?.code ?? "", /DISABLED/);
	assert.match(git.error?.message ?? "", /not wired in 0\.0\.11/);
	const readViaApply = envelope(await h.applyConnector({ connector: "ssh", action: "list_plans" }));
	assert.equal(readViaApply.ok, false);
	assert.match(readViaApply.error?.code ?? "", /INVALID_INPUT/);
	const unknownAction = envelope(await h.applyConnector({ connector: "ssh", action: "pwn" }));
	assert.equal(unknownAction.ok, false);
	assert.match(unknownAction.error?.code ?? "", /DISABLED|INVALID_INPUT/);
	const unknownConnector = envelope(await h.applyConnector({ connector: "ftp", action: "status" }));
	assert.equal(unknownConnector.ok, false);
	assert.match(unknownConnector.error?.code ?? "", /INVALID_INPUT/);
	const unknownInspect = envelope(await h.readConnectors({ connector: "git", action: "status" }));
	assert.equal(unknownInspect.ok, false);
	assert.match(unknownInspect.error?.code ?? "", /DISABLED/);
	const writeInspect = envelope(await h.readConnectors({ connector: "ssh", action: "approve", planId: "sp-x" }));
	assert.equal(writeInspect.ok, false);
	assert.match(writeInspect.error?.code ?? "", /UNAUTHORIZED|INVALID_INPUT/);
	assert.equal(h.port.calls.length, 0);
	assert.equal(h.state.confirms, confirmsBefore);
	assert.deepEqual(snapshot(h.cwd), before);
});

test("A04 SSH approved preview is checked once and does not authorize another target or action", async (t) => {
	const h = await openHost(t, { product: true });
	const plan = envelope(
		await h.applyConnector({
			action: "upload",
			alias: "lab",
			localPath: "uploads/sample.txt",
			remotePath: "in/sample.txt",
		}),
	);
	assert.ok(plan.ok, JSON.stringify(plan));
	assert.equal(h.state.approvals, 1);
	assert.equal(h.state.confirms, 0);
	assert.equal(h.port.calls.length, 0);
	assert.ok(envelope(await h.applyConnector({ action: "approve", planId: (plan.result as Payload).planId })).ok);
	assert.equal(h.state.approvals, 2);
	assert.equal(h.state.confirms, 0);
	assert.equal(h.port.calls.length, 0);
	assert.equal(h.host.runtime.revokeAllSessionGrants(), 2);
});
test("SSH queue inspection is on demand and not artifact acceptance", async (t) => {
	const h = await openHost(t, { handler: () => okRun("") });
	for (const scheduler of ["slurm", "pbs"]) {
		const read = envelope(
			await h.readConnectors({ connector: "ssh", action: "srvstatus", alias: "lab", scheduler, jobId: "123" }),
		);
		assert.ok(read.ok, JSON.stringify(read));
		assert.equal((read.result as Payload).observation, "unknown");
		assert.equal((read.result as Payload).artifactsVerified, false);
		assert.equal(tailAfterAlias(h.port.calls.at(-1)!.argv, "lab")[0], scheduler === "slurm" ? "sacct" : "qstat");
	}
	assert.equal(h.state.approvals, 0);
});
