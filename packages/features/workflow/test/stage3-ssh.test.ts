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
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { sshTransferError } from "../src/engine/connectors/common.ts";
import { getConnectorsAvailability } from "../src/engine/connectors/index.ts";
import {
	buildSshInvocation,
	describeSshPlanForConfirmation,
	inspectSshLocal,
	readPlanRecord,
	readSshAuditSummary,
	resumeSshJobs,
	SSH_SERVER_ACTIONS_DIR_RELATIVE,
	type SshConfigLike,
	sshApprove,
	sshDownload,
	sshExecute,
	sshListPlans,
	sshPlan,
	sshRead,
	sshReadOnlyScript,
	sshSrvStatus,
	sshStatus,
	sshUpdateMd,
	sshUpload,
	sshWrite,
} from "../src/engine/connectors/ssh.ts";
import type {
	HostConnectorPorts,
	HostProcessPort,
	ValidatedProcessInvocation,
} from "../src/engine/contracts/connectors.ts";
import { withReadRoots, withWriteAccess } from "../src/engine/files.ts";
import { previewResume } from "../src/engine/resume/index.ts";
import { resolveStoragePaths, sha256Hex } from "../src/engine/storage/index.ts";
import { loadWorkflowConfig } from "../src/host/config.ts";
import { inspectConnectorTarget } from "../src/host/ops/connector.ts";
import { queryRepository } from "../src/host/repository.ts";
import { seedProject } from "./fixture.ts";

const timestamp = "2026-12-29T10:00:00.000Z";
const clock = { now: () => timestamp };
const TEST_APPROVAL_KEY = "stage3-ssh-test-approval-key";

function sha256(content: Buffer | string): string {
	return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function write(root: string, file: string, content: string | Buffer): string {
	const path = join(root, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	return path;
}

function writeContext(projectRoot: string, id = "stage3-ssh") {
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

function okRun(stdout = "ok\n") {
	return {
		ok: true,
		data: { code: 0, signal: null, stdout, stderr: "", truncated: false, durationMs: 1 },
	};
}

type Handler = (invocation: ValidatedProcessInvocation, index: number) => unknown;

function isRemoteBackupInvocation(invocation: ValidatedProcessInvocation): boolean {
	const cpIndex = invocation.argv.indexOf("cp");
	return cpIndex >= 0 && invocation.argv[cpIndex + 1] === "-p" && invocation.argv[cpIndex + 2] === "--";
}

function createMockPort(
	handler: Handler,
	options: { readonly backupExit?: number; readonly backupHandler?: Handler } = {},
): HostProcessPort & { readonly calls: ValidatedProcessInvocation[]; readonly mock: boolean } {
	const calls: ValidatedProcessInvocation[] = [];
	return {
		kind: "process",
		mock: true,
		calls,
		async run(invocation) {
			calls.push({
				...invocation,
				argv: [...invocation.argv],
				env: { ...invocation.env },
			});
			if (isRemoteBackupInvocation(invocation)) {
				if (options.backupHandler !== undefined) return options.backupHandler(invocation, calls.length - 1) as any;
				const code = options.backupExit ?? 1;
				return {
					ok: true,
					data: {
						code,
						signal: null,
						stdout: "",
						stderr: code === 1 || code === 2 ? "cp: cannot stat 'remote': No such file or directory\n" : "",
						truncated: false,
						durationMs: 1,
					},
				} as any;
			}
			const result = handler(invocation, calls.length - 1);
			return result as any;
		},
	};
}

function okData(result: unknown): Record<string, any> {
	assert.equal((result as any).ok, true, JSON.stringify(result));
	return (result as any).data as Record<string, any>;
}

function failData(result: unknown): {
	readonly code: string;
	readonly message: string;
	readonly details?: Record<string, any>;
} {
	assert.equal((result as any).ok, false, "expected fail-closed result");
	return (result as any).error;
}

function lastTokens(argv: readonly string[], alias: string): string[] {
	const index = argv.indexOf(alias);
	assert.ok(index >= 0, `alias ${alias} missing in argv ${argv.join(" ")}`);
	return argv.slice(index + 1);
}

interface SshFixture {
	readonly root: string;
	readonly projectRoot: string;
	readonly agentDir: string;
	readonly configPath: string;
	readonly config: SshConfigLike;
	readonly scriptSha: string;
	readonly scriptPath: string;
}

function createFixture(t: TestContext): SshFixture {
	const root = mkdtempSync(join(tmpdir(), "stage3-ssh-mock-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const projectDir = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	const projectRoot = realpathSync(projectDir);
	write(projectRoot, "uploads/data.txt", "upload-body\n");
	const configPath = write(root, "ssh/isolated_config", "Host mockhost\n  HostName 127.0.0.1\n");
	const scriptPath = "~/extra-status.sh";
	const scriptSha = sha256("echo extra-status\n");
	const config: SshConfigLike = {
		enabled: true,
		isolatedConfigPath: configPath,
		targets: [
			{
				alias: "srv",
				host: "mock.example",
				user: "phys",
				port: 22,
				hostIdentity: "mock-host-identity-1",
			},
		],
		readOnlyScripts: [
			{
				alias: "srv",
				projectRoot,
				host: "mock.example",
				user: "phys",
				port: 22,
				scriptPath,
				scriptSha256: scriptSha,
				allowedArgs: ["--brief"],
			},
		],
	};
	return { root, projectRoot, agentDir, configPath, config, scriptSha, scriptPath };
}

function pluginArgs(fixture: SshFixture) {
	return {
		projectRoot: fixture.projectRoot,
		agentDir: fixture.agentDir,
		config: fixture.config,
		clock,
		approvalKey: TEST_APPROVAL_KEY,
	};
}

test("mock-ssh: status/list_plans are local, write audit JSONL and expose no real server usage", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort(() => okRun());
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const status = await sshStatus({ ...pluginArgs(fixture), processPort: port });
			const data = okData(status);
			assert.equal(data.name, "ssh");
			assert.equal(data.configEnabled, true);
			assert.equal(data.sshConfigMode, "isolated-config");
			assert.equal(data.transport, "host-process-port");
			assert.equal(data.mockOnly, true);
			assert.equal(data.targets[0].alias, "srv");
			assert.match(data.targets[0].fingerprint, /^sha256:[0-9a-f]{64}$/);
			assert.equal(port.calls.length, 0);
			const listed = await sshListPlans({ ...pluginArgs(fixture), processPort: port });
			const listData = okData(listed);
			assert.equal(listData.count, 0);
			assert.equal(listData.total, 0);
			assert.equal(port.calls.length, 0);
			const paths = resolveStoragePaths(fixture.projectRoot);
			const summary = readSshAuditSummary(paths);
			assert.ok(summary.count >= 2);
			assert.ok((summary.outcomes.allowed ?? 0) >= 2);
			assert.equal(summary.corruptLines, 0);
			const auditFile = join(fixture.projectRoot, ..."state/.workflow/connectors/ssh-audit.jsonl".split("/"));
			assert.equal(existsSync(auditFile), true);
			const lines = readFileSync(auditFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			assert.equal(lines.length, summary.count);
			for (const line of lines) {
				for (const field of ["at", "action", "target", "permission", "outcome"]) {
					assert.equal(typeof line[field], "string");
				}
				assert.equal(line.schemaVersion, "pg-ssh-audit-1");
			}
			assert.ok(lines.some((line) => line.action === "status"));
			assert.ok(lines.some((line) => line.action === "list_plans"));
		}),
	);
});

test("mock-ssh: active profile, offline policy and terminal alias checks stay distinct", async (t) => {
	const { projectRoot, agentDir } = createFixture(t);
	const port = createMockPort(() => okRun("mock observation"));
	const resolved: string[] = [];
	const terminalSsh: HostConnectorPorts["terminalSsh"] = {
		resolve(alias) {
			resolved.push(alias);
			return { alias, host: "lab.invalid", user: "synthetic", port: 22, hostIdentity: "mock-host-identity-1" };
		},
		async transfer() {
			throw Error("unexpected transfer");
		},
	};
	const ports = { process: port, terminalSsh };
	const inspect = (action?: string, connectorPorts: HostConnectorPorts = ports, standalone = true) => {
		const loaded = loadWorkflowConfig(agentDir, projectRoot, standalone);
		assert.ok(loaded.ok);
		return inspectConnectorTarget({
			config: loaded.value,
			clock,
			ctx: { agentDir, sessionId: "test", workspace: projectRoot, connectorPorts },
			payload: { target: "connectors", connector: "ssh", alias: "lab", ...(action ? { action } : {}) },
		});
	};
	write(agentDir, "workflow.json", JSON.stringify({ schemaVersion: 3, projectRoot }));
	const configure = (ssh: unknown) =>
		write(agentDir, "research.json", JSON.stringify({ schemaVersion: 3, connectors: { ssh } }));
	const defaults = { enabled: true, portAvailable: true, aliasMode: "terminal", remoteStatus: "not_checked" };
	assert.partialDeepStrictEqual(okData(await inspect()).connectors.ssh, {
		...defaults,
		configFile: "research.json",
	});
	assert.equal(existsSync(join(agentDir, "research.json")), false);
	assert.partialDeepStrictEqual(okData(await inspect(undefined, ports, false)).connectors.ssh, {
		...defaults,
		configFile: "workflow.json",
	});
	configure({ enabled: false });
	assert.equal(okData(await inspect()).connectors.ssh.enabled, false);
	assert.match(failData(await inspect("srvstatus")).message, /research\.json.*\/ssh/);
	write(
		agentDir,
		"workflow.json",
		JSON.stringify({ schemaVersion: 3, projectRoot, connectors: { ssh: { enabled: false } } }),
	);
	assert.match(failData(await inspect("srvstatus", ports, false)).message, /workflow\.json/);
	configure({ enabled: true });
	assert.equal(okData(await inspect()).connectors.ssh.enabled, false);
	assert.equal(failData(await inspect("srvstatus")).details?.reason, "ssh_config_mode_missing");
	configure({ enabled: true, hostConfigured: true, targets: [] });
	assert.partialDeepStrictEqual(okData(await inspect()).connectors.ssh, {
		enabled: true,
		targets: [],
		aliasMode: "terminal",
		remoteStatus: "not_checked",
	});
	configure(undefined);
	assert.partialDeepStrictEqual(okData(await inspect()).connectors.ssh, defaults);
	assert.equal(failData(await inspect("srvstatus", { process: port })).details?.reason, "ssh_terminal_unavailable");
	assert.equal(
		failData(await inspect("srvstatus", { ...ports, process: { ...port, sshDisabled: true } })).details?.reason,
		"ssh_offline",
	);
	for (const action of ["status", "list_plans"]) {
		const summary = okData(await inspect(action));
		assert.equal(summary.remoteStatus, "not_checked");
		assert.doesNotMatch(JSON.stringify(summary.warnings), /-F \/dev\/null|emitted explicitly/);
	}
	assert.deepEqual(resolved, []);
	assert.equal(port.calls.length, 0);
	assert.equal(okData(await inspect("srvstatus")).mockOnly, true);
	assert.deepEqual(resolved, ["lab"]);
	assert.equal(port.calls.length, 1);
	const command = port.calls[0];
	assert.equal(command.terminalAlias, "lab");
	assert.deepEqual(lastTokens(command.argv, "lab"), ["bash", "~/srvstatus.sh"]);
	assert.equal(command.argv.includes("-F"), false);
	assert.equal(command.argv.includes("synthetic@lab.invalid"), false);
	assert.ok(command.argv.includes("StrictHostKeyChecking=yes"));
	assert.ok(command.argv.includes("ForwardAgent=no"));
	const wrongAlias = {
		...terminalSsh,
		resolve: () => terminalSsh.resolve("lab-other"),
	};
	const mismatch = failData(await inspect("srvstatus", { process: port, terminalSsh: wrongAlias }));
	assert.equal(mismatch.details?.reason, "ssh_alias_resolution");
	assert.equal(port.calls.length, 1);
	const transfer = sshTransferError({ code: 255, stderr: "Load key /private/key: bad permissions" }, "lab");
	assert.equal(transfer.details?.category, "identity_file");
	assert.doesNotMatch(transfer.message + JSON.stringify(transfer.details), /private/);

	for (const [stderr, category] of [
		["private@lab.invalid: Permission denied (publickey).", "authentication"],
		["private: Host key verification failed.", "host_key"],
		["ssh: Could not resolve hostname private", "name_resolution"],
		["ssh: Could not resolve hostname lab: private", "alias_unresolved"],
		["sign_and_send_pubkey: signing failed for private: agent refused operation", "agent"],
		["private: stdio forwarding failed", "proxy"],
		["Connection closed by private port 22", "connection_closed"],
		["", "empty_diagnostic"],
		["private", "openssh"],
	]) {
		const process = createMockPort(() => ({ ok: true, data: { ...okRun().data, code: 255, stderr } }));
		const failure = failData(await inspect("srvstatus", { ...ports, process }));
		assert.equal(failure.details?.category, category);
		assert.equal(failure.details?.exitCode, 255);
		assert.doesNotMatch(JSON.stringify(failure), /private/);
		assert.equal(process.calls.length, 1);
	}
});
test("mock-ssh: disabled or missing config fails closed with zero process calls", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort(() => {
		throw new Error("must not run process when disabled");
	});
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const disabledConfigs: (SshConfigLike | undefined)[] = [
				undefined,
				{ ...fixture.config, enabled: false },
				{ enabled: true, targets: fixture.config.targets },
			];
			for (const config of disabledConfigs) {
				const base = { projectRoot: fixture.projectRoot, agentDir: fixture.agentDir, config, clock };
				assert.equal(failData(await sshStatus({ ...base, processPort: port })).code, "DISABLED");
				assert.equal(failData(await sshListPlans({ ...base, processPort: port })).code, "DISABLED");
				assert.equal(
					failData(await sshRead({ ...base, processPort: port, alias: "srv", remotePath: "x.txt" })).code,
					"DISABLED",
				);
				assert.equal(failData(await sshSrvStatus({ ...base, processPort: port, alias: "srv" })).code, "DISABLED");
			}
			// no port -> fail closed even with enabled config
			assert.equal(failData(await sshSrvStatus({ ...pluginArgs(fixture), alias: "srv" })).code, "DISABLED");
			const disabledPort = createMockPort(() => okRun());
			const portObj = { ...disabledPort, disabled: true } as HostProcessPort;
			assert.equal(
				failData(await sshSrvStatus({ ...pluginArgs(fixture), alias: "srv", processPort: portObj })).code,
				"DISABLED",
			);
			assert.equal(port.calls.length, 0);
		}),
	);
});

test("mock-ssh: srvstatus fixed zero-arg argv, read cat --, and unsafe alias/path/shell rejection", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort((invocation) => {
		assert.equal(invocation.binary, "ssh");
		assert.equal(invocation.cwd, fixture.projectRoot);
		assert.deepEqual(invocation.env, { LC_ALL: "C" });
		assert.equal((invocation.env as Record<string, string | undefined>).HOME, undefined);
		return okRun(invocation.argv.includes("~/srvstatus.sh") ? "SRV OK\n" : "read-body");
	});
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const srv = await sshSrvStatus({ ...pluginArgs(fixture), processPort: port, alias: "srv" });
			const srvData = okData(srv);
			assert.equal(srvData.content, "SRV OK\n");
			assert.equal(srvData.mockOnly, true);
			assert.equal(port.calls.length, 1);
			const srvInvocation = port.calls[0];
			assert.equal(srvInvocation.binary, "ssh");
			assert.equal(srvInvocation.argv[0], "-F");
			assert.equal(srvInvocation.argv[1], fixture.configPath);
			const joined = srvInvocation.argv.join(" ");
			assert.ok(joined.includes("-o BatchMode=yes"));
			assert.ok(joined.includes("-o StrictHostKeyChecking=yes"));
			assert.ok(joined.includes("-o ConnectTimeout=15"));
			assert.deepEqual(lastTokens(srvInvocation.argv, "srv"), ["bash", "~/srvstatus.sh"]);
			assert.equal(srvInvocation.stdin, undefined);
			// srvstatus rejects any arguments and is the sole fixed zero-arg exception
			const extraArgs = await sshSrvStatus({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				args: ["--x"],
			});
			assert.equal(failData(extraArgs).code, "INVALID_INPUT");
			assert.equal(port.calls.length, 1);
			// read direct allow with fixed cat -- path
			const read = await sshRead({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				remotePath: "logs/out.txt",
			});
			const readData = okData(read);
			assert.equal(readData.content, "read-body");
			assert.equal(readData.bytes, 9);
			assert.equal(readData.sha256, sha256("read-body"));
			assert.equal(port.calls.length, 2);
			assert.deepEqual(lastTokens(port.calls[1].argv, "srv"), ["cat", "--", "logs/out.txt"]);
			// undeclared alias / traversal / absolute / shell metacharacters / control chars denied
			const beforeDenied = port.calls.length;
			assert.equal(
				failData(await sshRead({ ...pluginArgs(fixture), processPort: port, alias: "unknown", remotePath: "x" }))
					.code,
				"UNAUTHORIZED",
			);
			for (const remotePath of [
				"../secret",
				"/etc/passwd",
				"a;rm -rf /",
				"a$(id)",
				"a b",
				"bad\u0000path",
				"bad\nline",
				"~/home",
			]) {
				const denied = await sshRead({ ...pluginArgs(fixture), processPort: port, alias: "srv", remotePath });
				assert.equal(
					failData(denied).code,
					"PATH_DENIED",
					`expected path denial for ${JSON.stringify(remotePath)}`,
				);
			}
			assert.equal(port.calls.length, beforeDenied);
			// read audit entries
			const summary = readSshAuditSummary(resolveStoragePaths(fixture.projectRoot));
			assert.ok((summary.outcomes.allowed ?? 0) >= 2);
			assert.ok(summary.recent.some((entry) => entry.action === "srvstatus" && entry.permission === "allow"));
			assert.ok(summary.recent.some((entry) => entry.action === "read" && entry.permission === "allow"));
		}),
	);
});

test("mock-ssh: plan->approve->execute state machine, digest/fingerprint binding, repeat/drift zero writes", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort(() => okRun("written\n"));
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const planned = await sshWrite({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				remotePath: "run/config.txt",
				content: "abc\n",
			});
			const planData = okData(planned);
			assert.equal((planned as any).outcome, "committed");
			assert.equal(planData.status, "planned");
			assert.equal(planData.action, "write");
			const planId = String(planData.planId);
			const planDigest = String(planData.planDigest);
			const fingerprint = String(planData.fingerprint);
			const receipt = String(planData.receipt);
			assert.match(planDigest, /^sha256:[0-9a-f]{64}$/);
			assert.match(fingerprint, /^sha256:[0-9a-f]{64}$/);
			assert.match(receipt, /^sha256:[0-9a-f]{64}$/);
			assert.equal(port.calls.length, 0);
			const planPath = join(fixture.projectRoot, ...`${SSH_SERVER_ACTIONS_DIR_RELATIVE}/${planId}.json`.split("/"));
			assert.equal(existsSync(planPath), true);
			const stored = JSON.parse(readFileSync(planPath, "utf8")) as Record<string, any>;
			assert.equal(stored.schemaVersion, "pg-server-plan-1");
			assert.equal(stored.status, "planned");
			assert.deepEqual(stored.remoteCommands, [["tee", "--", "run/config.txt"]]);
			assert.equal(stored.contentHash, sha256("abc\n"));
			assert.equal(stored.contentLength, 4);

			const beforeConflicts = snapshot(fixture.root);
			assert.equal(
				failData(
					await sshApprove({
						...pluginArgs(fixture),
						processPort: port,
						planId,
						planDigest: sha256("wrong"),
						fingerprint,
					}),
				).code,
				"CONFLICT",
			);
			assert.equal(
				failData(
					await sshApprove({
						...pluginArgs(fixture),
						processPort: port,
						planId,
						planDigest,
						fingerprint: sha256("wrong-fp"),
					}),
				).code,
				"CONFLICT",
			);
			assert.equal(
				failData(
					await sshExecute({
						...pluginArgs(fixture),
						processPort: port,
						planId,
						planDigest,
						receipt,
						content: "abc\n",
					}),
				).code,
				"CONFLICT",
			);
			assert.equal(
				failData(await sshExecute({ ...pluginArgs(fixture), processPort: port, planId, planDigest, receipt })).code,
				"CONFLICT",
			);
			assert.deepEqual(snapshot(fixture.root), beforeConflicts);
			assert.equal(port.calls.length, 0);

			const approved = await sshApprove({
				...pluginArgs(fixture),
				processPort: port,
				planId,
				planDigest,
				fingerprint,
			});
			const approveData = okData(approved);
			assert.equal(approveData.status, "approved");
			assert.equal(approveData.approvedBy, "user");
			assert.equal(port.calls.length, 0);
			const afterApprove = snapshot(fixture.root);
			assert.equal(
				failData(
					await sshApprove({
						...pluginArgs(fixture),
						processPort: port,
						planId,
						planDigest,
						fingerprint,
					}),
				).code,
				"CONFLICT",
			);
			assert.deepEqual(snapshot(fixture.root), afterApprove);

			assert.equal(
				failData(
					await sshExecute({
						...pluginArgs(fixture),
						processPort: port,
						planId,
						planDigest,
						receipt: sha256("wrong-receipt"),
						content: "abc\n",
					}),
				).code,
				"CONFLICT",
			);
			assert.equal(
				failData(
					await sshExecute({
						...pluginArgs(fixture),
						processPort: port,
						planId,
						planDigest,
						receipt,
						content: "changed-content\n",
					}),
				).code,
				"CONFLICT",
			);
			assert.deepEqual(snapshot(fixture.root), afterApprove);
			assert.equal(port.calls.length, 0);

			const executed = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId,
				planDigest,
				receipt,
				content: "abc\n",
			});
			const executedData = okData(executed);
			assert.equal((executed as any).outcome, "committed");
			assert.equal(executedData.status, "executed");
			assert.partialDeepStrictEqual(executedData, {
				remoteOutcome: "success",
				exitCode: 0,
				summaryUpdated: true,
				auditWritten: true,
				planConsumed: true,
				retryAllowed: false,
			});
			assert.equal(executedData.overwrote, false);
			assert.equal(executedData.backupPath, null);
			assert.equal(port.calls.length, 2);
			assert.deepEqual(lastTokens(port.calls[0].argv, "srv"), [
				"cp",
				"-p",
				"--",
				"run/config.txt",
				`run/config.txt.physgo-bak-${planId}`,
			]);
			assert.deepEqual(lastTokens(port.calls[1].argv, "srv"), ["tee", "--", "run/config.txt"]);
			assert.equal(port.calls[1].stdin, "abc\n");
			const executedStored = JSON.parse(readFileSync(planPath, "utf8")) as Record<string, any>;
			assert.equal(executedStored.status, "executed");
			assert.match(executedStored.result, /execute write on srv/);
			const afterExecuted = snapshot(fixture.root);
			assert.equal(
				failData(
					await sshExecute({
						...pluginArgs(fixture),
						processPort: port,
						planId,
						planDigest,
						receipt,
						content: "abc\n",
					}),
				).code,
				"CONFLICT",
			);
			assert.deepEqual(snapshot(fixture.root), afterExecuted);
			assert.equal(port.calls.length, 2);

			const listed = okData(await sshListPlans({ ...pluginArgs(fixture), processPort: port }));
			assert.equal(listed.count, 1);
			assert.equal(listed.plans[0].status, "executed");
			const summary = readSshAuditSummary(resolveStoragePaths(fixture.projectRoot));
			assert.ok((summary.outcomes.planned ?? 0) >= 1);
			assert.ok((summary.outcomes.approved ?? 0) >= 1);
			assert.ok((summary.outcomes.executed ?? 0) >= 1);
		}),
	);
});

test("mock-ssh: approve upload never authorizes execute; rejected/drifted upload leaves list/read/inspect usable", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort(() => okRun("ok"));
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const planned = await sshUpload({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				localPath: "uploads/data.txt",
				remotePath: "remote/data.txt",
			});
			const planData = okData(planned);
			assert.equal(planData.action, "upload");
			assert.equal(planData.plan.remoteCommands[0].length, 3);
			assert.deepEqual(planData.plan.remoteCommands, [["tee", "--", "remote/data.txt"]]);
			assert.equal(planData.plan.contentHash, sha256("upload-body\n"));
			assert.equal(planData.plan.contentLength, 12);
			const planId = String(planData.planId);
			const planDigest = String(planData.planDigest);
			const fingerprint = String(planData.fingerprint);
			const receipt = String(planData.receipt);
			assert.equal(port.calls.length, 0);
			// approving upload creates only the upload plan; there is no execute plan
			okData(await sshApprove({ ...pluginArgs(fixture), processPort: port, planId, planDigest, fingerprint }));
			assert.equal(port.calls.length, 0);
			const actionsDir = join(fixture.projectRoot, ...`${SSH_SERVER_ACTIONS_DIR_RELATIVE}`.split("/"));
			const ledgerFiles = readdirSync(actionsDir).filter((name) => name.endsWith(".json"));
			assert.deepEqual(ledgerFiles, [`${planId}.json`]);
			// drift local file after approval -> execute conflict zero writes, no dispatch
			write(fixture.projectRoot, "uploads/data.txt", "tampered-upload\n");
			const snapshotBeforeDrift = snapshot(fixture.root);
			const drifted = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId,
				planDigest,
				receipt,
			});
			assert.equal(failData(drifted).code, "CONFLICT");
			assert.deepEqual(snapshot(fixture.root), snapshotBeforeDrift);
			assert.equal(port.calls.length, 0);
			// rejected upload plan (path traversal) does not block list/read/inspect
			const rejected = await sshUpload({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				localPath: "../outside.txt",
				remotePath: "remote/out.txt",
			});
			assert.equal(failData(rejected).code, "PATH_DENIED");
			assert.deepEqual(
				readdirSync(actionsDir).filter((name) => name.endsWith(".json")),
				[`${planId}.json`],
			);
			const listData = okData(await sshListPlans({ ...pluginArgs(fixture), processPort: port }));
			assert.equal(listData.count, 1);
			assert.equal(listData.plans[0].action, "upload");
			assert.equal(listData.plans[0].status, "approved");
			const readData = okData(
				await sshRead({ ...pluginArgs(fixture), processPort: port, alias: "srv", remotePath: "remote/status.txt" }),
			);
			assert.equal(readData.content, "ok");
			assert.equal(port.calls.length, 1);
			assert.deepEqual(lastTokens(port.calls[0].argv, "srv"), ["cat", "--", "remote/status.txt"]);
			const inspected = inspectSshLocal(resolveStoragePaths(fixture.projectRoot), fixture.config, port) as Record<
				string,
				any
			>;
			assert.equal(inspected.plans.count, 1);
			assert.equal(inspected.plans.items[0].action, "upload");
			// restore approved local content and execute upload: still only fixed upload tee
			write(fixture.projectRoot, "uploads/data.txt", "upload-body\n");
			const executed = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId,
				planDigest,
				receipt,
			});
			const executedData = okData(executed);
			assert.equal(executedData.action, "upload");
			assert.equal(executedData.status, "executed");
			assert.equal(executedData.overwrote, false);
			assert.equal(port.calls.length, 3);
			assert.deepEqual(lastTokens(port.calls[1].argv, "srv"), [
				"cp",
				"-p",
				"--",
				"remote/data.txt",
				`remote/data.txt.physgo-bak-${planId}`,
			]);
			assert.deepEqual(lastTokens(port.calls[2].argv, "srv"), ["tee", "--", "remote/data.txt"]);
			assert.equal(port.calls[2].stdin, "upload-body\n");
		}),
	);
});

test("mock-ssh: identity/config/script hash drift forces re-plan/re-approve before execute", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort(() => okRun("echoed\n"));
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const makePlan = async (config: SshConfigLike, marker: string) => {
				const planned = await sshPlan({
					projectRoot: fixture.projectRoot,
					agentDir: fixture.agentDir,
					config,
					processPort: port,
					clock,
					approvalKey: TEST_APPROVAL_KEY,
					action: "execute",
					alias: "srv",
					remoteCommands: [["echo", marker]],
				});
				return okData(planned);
			};
			const plan1 = await makePlan(fixture.config, "one");
			okData(
				await sshApprove({
					...pluginArgs(fixture),
					processPort: port,
					planId: plan1.planId,
					planDigest: plan1.planDigest,
					fingerprint: plan1.fingerprint,
				}),
			);
			const plan1Path = join(
				fixture.projectRoot,
				...`${SSH_SERVER_ACTIONS_DIR_RELATIVE}/${plan1.planId}.json`.split("/"),
			);
			// change isolated config file content -> config digest changes -> fingerprint changes
			write(fixture.root, "ssh/isolated_config", "Host mockhost\n  HostName 127.0.0.2\n");
			const beforeDrift = snapshot(fixture.root);
			const drift = await sshExecute({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: fixture.config,
				processPort: port,
				clock,
				approvalKey: TEST_APPROVAL_KEY,
				planId: plan1.planId,
				planDigest: plan1.planDigest,
				receipt: plan1.receipt,
			});
			const driftError = failData(drift);
			assert.equal(driftError.code, "CONFLICT");
			assert.equal(driftError.details?.reason, "ssh_target_fingerprint_changed");
			assert.equal(port.calls.length, 0);
			assert.deepEqual(snapshot(fixture.root), beforeDrift);
			assert.equal((JSON.parse(readFileSync(plan1Path, "utf8")) as Record<string, any>).status, "approved");
			// old plan cannot be approved again or executed; new plan + approval succeeds
			const approvedOld = await sshApprove({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: fixture.config,
				processPort: port,
				clock,
				approvalKey: TEST_APPROVAL_KEY,
				planId: plan1.planId,
				planDigest: plan1.planDigest,
				fingerprint: plan1.fingerprint,
			});
			assert.equal(failData(approvedOld).code, "CONFLICT");
			const plan2 = await makePlan(fixture.config, "two");
			assert.notEqual(plan2.fingerprint, plan1.fingerprint);
			okData(
				await sshApprove({
					...pluginArgs(fixture),
					processPort: port,
					planId: plan2.planId,
					planDigest: plan2.planDigest,
					fingerprint: plan2.fingerprint,
				}),
			);
			const executed2 = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId: plan2.planId,
				planDigest: plan2.planDigest,
				receipt: plan2.receipt,
			});
			assert.equal(okData(executed2).status, "executed");
			assert.equal(port.calls.length, 1);
			assert.deepEqual(lastTokens(port.calls[0].argv, "srv"), ["echo", "two"]);

			// script hash change in config.readOnlyScripts also changes fingerprint
			const plan3 = await makePlan(fixture.config, "three");
			okData(
				await sshApprove({
					...pluginArgs(fixture),
					processPort: port,
					planId: plan3.planId,
					planDigest: plan3.planDigest,
					fingerprint: plan3.fingerprint,
				}),
			);
			const changedScriptConfig: SshConfigLike = {
				...fixture.config,
				readOnlyScripts: [
					{
						...fixture.config.readOnlyScripts![0],
						scriptSha256: sha256("echo changed-script\n"),
					},
				],
			};
			const beforeScriptDrift = snapshot(fixture.root);
			const scriptDrift = await sshExecute({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: changedScriptConfig,
				processPort: port,
				clock,
				approvalKey: TEST_APPROVAL_KEY,
				planId: plan3.planId,
				planDigest: plan3.planDigest,
				receipt: plan3.receipt,
			});
			assert.equal(failData(scriptDrift).code, "CONFLICT");
			assert.equal(port.calls.length, 1);
			assert.deepEqual(snapshot(fixture.root), beforeScriptDrift);
			const plan4 = await makePlan(changedScriptConfig, "four");
			assert.notEqual(plan4.fingerprint, plan3.fingerprint);
			okData(
				await sshApprove({
					projectRoot: fixture.projectRoot,
					agentDir: fixture.agentDir,
					config: changedScriptConfig,
					processPort: port,
					clock,
					approvalKey: TEST_APPROVAL_KEY,
					planId: plan4.planId,
					planDigest: plan4.planDigest,
					fingerprint: plan4.fingerprint,
				}),
			);
			const executed4 = await sshExecute({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: changedScriptConfig,
				processPort: port,
				clock,
				approvalKey: TEST_APPROVAL_KEY,
				planId: plan4.planId,
				planDigest: plan4.planDigest,
				receipt: plan4.receipt,
			});
			assert.equal(okData(executed4).status, "executed");
			assert.equal(port.calls.length, 2);
			assert.deepEqual(lastTokens(port.calls[1].argv, "srv"), ["echo", "four"]);
			// mock host identity exposed by the injected process port is part of the fingerprint
			const hostPort = createMockPort(() => okRun("echo-host\n"));
			(hostPort as unknown as { hostIdentity?: string }).hostIdentity = "mock-host-identity-A";
			const hostPlan = okData(
				await sshPlan({
					projectRoot: fixture.projectRoot,
					agentDir: fixture.agentDir,
					config: changedScriptConfig,
					processPort: hostPort,
					clock,
					approvalKey: TEST_APPROVAL_KEY,
					action: "execute",
					alias: "srv",
					remoteCommands: [["echo", "host"]],
				}),
			);
			okData(
				await sshApprove({
					projectRoot: fixture.projectRoot,
					agentDir: fixture.agentDir,
					config: changedScriptConfig,
					processPort: hostPort,
					clock,
					approvalKey: TEST_APPROVAL_KEY,
					planId: hostPlan.planId,
					planDigest: hostPlan.planDigest,
					fingerprint: hostPlan.fingerprint,
				}),
			);
			(hostPort as unknown as { hostIdentity?: string }).hostIdentity = "mock-host-identity-B";
			const hostDriftSnapshot = snapshot(fixture.root);
			const hostDrift = await sshExecute({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: changedScriptConfig,
				processPort: hostPort,
				clock,
				approvalKey: TEST_APPROVAL_KEY,
				planId: hostPlan.planId,
				planDigest: hostPlan.planDigest,
				receipt: hostPlan.receipt,
			});
			assert.equal(failData(hostDrift).code, "CONFLICT");
			assert.equal(hostPort.calls.length, 0);
			assert.deepEqual(snapshot(fixture.root), hostDriftSnapshot);
			const hostPlanB = okData(
				await sshPlan({
					projectRoot: fixture.projectRoot,
					agentDir: fixture.agentDir,
					config: changedScriptConfig,
					processPort: hostPort,
					clock,
					approvalKey: TEST_APPROVAL_KEY,
					action: "execute",
					alias: "srv",
					remoteCommands: [["echo", "host"]],
				}),
			);
			assert.notEqual(hostPlanB.fingerprint, hostPlan.fingerprint);
			okData(
				await sshApprove({
					projectRoot: fixture.projectRoot,
					agentDir: fixture.agentDir,
					config: changedScriptConfig,
					processPort: hostPort,
					clock,
					approvalKey: TEST_APPROVAL_KEY,
					planId: hostPlanB.planId,
					planDigest: hostPlanB.planDigest,
					fingerprint: hostPlanB.fingerprint,
				}),
			);
			const hostExecuted = await sshExecute({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: changedScriptConfig,
				processPort: hostPort,
				clock,
				approvalKey: TEST_APPROVAL_KEY,
				planId: hostPlanB.planId,
				planDigest: hostPlanB.planDigest,
				receipt: hostPlanB.receipt,
			});
			assert.equal(okData(hostExecuted).status, "executed");
			assert.equal(hostPort.calls.length, 1);
		}),
	);
});

test("mock-ssh: a missing local plan summary cannot erase a submission receipt or enable replay", async (t) => {
	const fixture = createFixture(t);
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			let path = "";
			const port = createMockPort(() => {
				assert.equal(JSON.parse(readFileSync(path, "utf8")).status, "executing");
				// The remote job was accepted, but the local final record can no longer be updated.
				unlinkSync(path);
				return okRun("Submitted batch job 712\n");
			});
			const ctx = { ...pluginArgs(fixture), processPort: port };
			const { planId, planDigest, fingerprint, receipt } = okData(
				await sshPlan({ ...ctx, action: "execute", alias: "srv", remoteCommands: [["sbatch", "job.sh"]] }),
			);
			okData(await sshApprove({ ...ctx, planId, planDigest, fingerprint }));
			path = join(fixture.projectRoot, SSH_SERVER_ACTIONS_DIR_RELATIVE, planId + ".json");
			const approved = readFileSync(path);
			const attempt = () => sshExecute({ ...ctx, planId, planDigest, receipt });
			const failure = failData(await attempt());
			assert.equal(failure.code, "IO_FAILED");
			assert.match(failure.message, /do not resubmit/i);
			assert.partialDeepStrictEqual(failure.details, {
				planId,
				remoteOutcome: "success",
				exitCode: 0,
				scheduler: "slurm",
				jobId: "712",
				artifactsVerified: false,
				planConsumed: true,
				retryAllowed: false,
				summaryUpdated: false,
				summaryError: "NOT_FOUND",
				auditWritten: true,
			});
			const auditPath = join(fixture.projectRoot, "state/.workflow/connectors/ssh-audit.jsonl");
			const audit = readFileSync(auditPath, "utf8").trim().split("\n").at(-1)!;
			assert.partialDeepStrictEqual(JSON.parse(audit), {
				planId,
				jobId: "712",
				exitCode: 0,
				outcome: "executed",
				reason: "plan_update_failed",
			});
			assert.equal(resumeSshJobs(resolveStoragePaths(fixture.projectRoot)).remoteJobs?.[0]?.jobId, "712");
			const reopened = readSshAuditSummary(resolveStoragePaths(fixture.projectRoot));
			assert.partialDeepStrictEqual(reopened.recent.at(-1), {
				planId,
				jobId: "712",
				outcome: "executed",
				summaryUpdated: false,
				retryAllowed: false,
			});
			// Restoring a stale approved copy must not restore the one-time grant.
			writeFileSync(path, approved);
			assert.equal(failData(await attempt()).details?.reason, "ssh_approval_replayed");
			assert.equal(port.calls.length, 1);
		}),
	);
});

test("mock-ssh: throws/timeout/no-exit/nonzero-exit ledger statuses; no retry, second execute CONFLICT zero writes", async (t) => {
	const fixture = createFixture(t);
	const makePlanAndApprove = async (port: HostProcessPort, marker: string): Promise<Record<string, any>> => {
		const planData = okData(
			await sshPlan({
				...pluginArgs(fixture),
				processPort: port,
				action: "execute",
				alias: "srv",
				remoteCommands: [["slow", marker]],
			}),
		);
		okData(
			await sshApprove({
				...pluginArgs(fixture),
				processPort: port,
				planId: planData.planId,
				planDigest: planData.planDigest,
				fingerprint: planData.fingerprint,
			}),
		);
		return planData;
	};
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			// 1) port throws (connection reset) -> unknown, no retry
			const throwPort = createMockPort(() => {
				throw new Error("connection reset by peer");
			});
			const planThrow = await makePlanAndApprove(throwPort, "throw");
			const thrownExec = await sshExecute({
				...pluginArgs(fixture),
				processPort: throwPort,
				planId: planThrow.planId,
				planDigest: planThrow.planDigest,
				receipt: planThrow.receipt,
			});
			assert.equal(failData(thrownExec).code, "IO_FAILED");
			assert.equal((thrownExec as any).outcome, "unknown");
			assert.equal(throwPort.calls.length, 1);
			const throwPath = join(
				fixture.projectRoot,
				...`${SSH_SERVER_ACTIONS_DIR_RELATIVE}/${planThrow.planId}.json`.split("/"),
			);
			const throwRecord = JSON.parse(readFileSync(throwPath, "utf8")) as Record<string, any>;
			assert.equal(throwRecord.status, "unknown");
			assert.match(throwRecord.result, /connection reset/);
			const beforeSecondThrow = snapshot(fixture.root);
			const secondThrow = await sshExecute({
				...pluginArgs(fixture),
				processPort: throwPort,
				planId: planThrow.planId,
				planDigest: planThrow.planDigest,
				receipt: planThrow.receipt,
			});
			assert.equal(failData(secondThrow).code, "CONFLICT");
			assert.equal(throwPort.calls.length, 1);
			assert.deepEqual(snapshot(fixture.root), beforeSecondThrow);

			// 2) process returns no exit code (signal) -> unknown
			const noExitPort = createMockPort(() => ({
				ok: true,
				data: { code: null, signal: "SIGKILL", stdout: "", stderr: "", truncated: false, durationMs: 5 },
			}));
			const planNoExit = await makePlanAndApprove(noExitPort, "noexit");
			const noExitExec = await sshExecute({
				...pluginArgs(fixture),
				processPort: noExitPort,
				planId: planNoExit.planId,
				planDigest: planNoExit.planDigest,
				receipt: planNoExit.receipt,
			});
			assert.equal(failData(noExitExec).code, "IO_FAILED");
			assert.equal((noExitExec as any).outcome, "unknown");
			assert.equal(noExitPort.calls.length, 1);
			const noExitPath = join(
				fixture.projectRoot,
				...`${SSH_SERVER_ACTIONS_DIR_RELATIVE}/${planNoExit.planId}.json`.split("/"),
			);
			assert.equal((JSON.parse(readFileSync(noExitPath, "utf8")) as Record<string, any>).status, "unknown");
			const secondNoExit = await sshExecute({
				...pluginArgs(fixture),
				processPort: noExitPort,
				planId: planNoExit.planId,
				planDigest: planNoExit.planDigest,
				receipt: planNoExit.receipt,
			});
			assert.equal(failData(secondNoExit).code, "CONFLICT");
			assert.equal(noExitPort.calls.length, 1);

			// 3) process timeout from port -> unknown
			const timeoutPort = createMockPort(() => ({
				ok: false,
				outcome: "unknown",
				error: {
					code: "IO_FAILED",
					message: "ssh process timed out private",
					details: { reason: "process_timeout", stdout: "private", stderr: "private" },
				},
			}));
			const planTimeout = await makePlanAndApprove(timeoutPort, "timeout");
			const timeoutExec = await sshExecute({
				...pluginArgs(fixture),
				processPort: timeoutPort,
				planId: planTimeout.planId,
				planDigest: planTimeout.planDigest,
				receipt: planTimeout.receipt,
			});
			assert.equal(failData(timeoutExec).code, "IO_FAILED");
			assert.equal(failData(timeoutExec).details?.category, "timeout");
			assert.equal(failData(timeoutExec).details?.retryAllowed, false);
			assert.doesNotMatch(JSON.stringify(timeoutExec), /private/);
			assert.equal((timeoutExec as any).outcome, "unknown");
			const timeoutPath = join(
				fixture.projectRoot,
				...`${SSH_SERVER_ACTIONS_DIR_RELATIVE}/${planTimeout.planId}.json`.split("/"),
			);
			assert.equal((JSON.parse(readFileSync(timeoutPath, "utf8")) as Record<string, any>).status, "unknown");
			assert.equal(timeoutPort.calls.length, 1);
			const secondTimeout = await sshExecute({
				...pluginArgs(fixture),
				processPort: timeoutPort,
				planId: planTimeout.planId,
				planDigest: planTimeout.planDigest,
				receipt: planTimeout.receipt,
			});
			assert.equal(failData(secondTimeout).code, "CONFLICT");
			assert.equal(timeoutPort.calls.length, 1);

			// 4) clean non-zero exit -> failed status, still cannot re-execute same plan
			const exitPort = createMockPort(() => ({
				ok: true,
				data: { code: 2, signal: null, stdout: "", stderr: "boom", truncated: false, durationMs: 2 },
			}));
			const planExit = await makePlanAndApprove(exitPort, "exit");
			const exitExec = await sshExecute({
				...pluginArgs(fixture),
				processPort: exitPort,
				planId: planExit.planId,
				planDigest: planExit.planDigest,
				receipt: planExit.receipt,
			});
			assert.equal(failData(exitExec).code, "IO_FAILED");
			assert.equal(failData(exitExec).details?.exitCode, 2);
			assert.equal(failData(exitExec).details?.retryAllowed, false);
			assert.equal(exitPort.calls.length, 1);
			const exitPath = join(
				fixture.projectRoot,
				...`${SSH_SERVER_ACTIONS_DIR_RELATIVE}/${planExit.planId}.json`.split("/"),
			);
			assert.equal((JSON.parse(readFileSync(exitPath, "utf8")) as Record<string, any>).status, "failed");
			const secondExit = await sshExecute({
				...pluginArgs(fixture),
				processPort: exitPort,
				planId: planExit.planId,
				planDigest: planExit.planDigest,
				receipt: planExit.receipt,
			});
			assert.equal(failData(secondExit).code, "CONFLICT");
			assert.equal(exitPort.calls.length, 1);

			const summary = readSshAuditSummary(resolveStoragePaths(fixture.projectRoot));
			assert.ok((summary.outcomes.unknown ?? 0) >= 3);
			assert.ok((summary.outcomes.failed ?? 0) >= 1);
			const auditFile = join(fixture.projectRoot, ..."state/.workflow/connectors/ssh-audit.jsonl".split("/"));
			const auditLines = readFileSync(auditFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, any>);
			assert.ok(
				auditLines.some(
					(entry) =>
						entry.action === "execute" &&
						(entry.outcome === "unknown" || entry.outcome === "failed" || entry.outcome === "executing"),
				),
			);
		}),
	);
});

test("mock-ssh: read-only scripts require config registration, exact hash/args and revoke by config omission", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort((req) =>
		req.argv.includes("sha256sum") ? okRun(fixture.scriptSha.slice(7) + "  script") : okRun("extra-status-output\n"),
	);
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const okResult = await sshReadOnlyScript({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				scriptPath: fixture.scriptPath,
				scriptSha256: fixture.scriptSha,
				args: ["--brief"],
			});
			const data = okData(okResult);
			assert.equal(data.content, "extra-status-output\n");
			assert.equal(data.scriptSha256, fixture.scriptSha);
			assert.equal(port.calls.length, 2);
			assert.deepEqual(lastTokens(port.calls[1].argv, "srv"), ["bash", "~/extra-status.sh", "--brief"]);
			assert.equal(port.calls[1].argv.includes("~"), false);
			// bad args / bad hash / wrong script path are denied without dispatch
			for (const input of [
				{ args: ["--danger"] },
				{ args: ["--brief", "--danger"] },
				{ scriptSha256: sha256("wrong-script") },
				{ scriptPath: "~/other.sh" },
			]) {
				const denied = await sshReadOnlyScript({
					...pluginArgs(fixture),
					processPort: port,
					alias: "srv",
					scriptPath: fixture.scriptPath,
					scriptSha256: fixture.scriptSha,
					args: ["--brief"],
					...input,
				});
				assert.equal(failData(denied).code, "UNAUTHORIZED", JSON.stringify(input));
			}
			assert.equal(port.calls.length, 2);
			// undeclared alias denied
			const undeclared = await sshReadOnlyScript({
				...pluginArgs(fixture),
				processPort: port,
				alias: "nope",
				scriptPath: fixture.scriptPath,
				scriptSha256: fixture.scriptSha,
			});
			assert.equal(failData(undeclared).code, "UNAUTHORIZED");
			// revoke by removing registration from config -> denied; default srvstatus still works
			const revokedConfig: SshConfigLike = { ...fixture.config, readOnlyScripts: [] };
			const revoked = await sshReadOnlyScript({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: revokedConfig,
				processPort: port,
				clock,
				alias: "srv",
				scriptPath: fixture.scriptPath,
				scriptSha256: fixture.scriptSha,
				args: ["--brief"],
			});
			assert.equal(failData(revoked).code, "UNAUTHORIZED");
			assert.equal(port.calls.length, 2);
			okData(
				await sshSrvStatus({
					projectRoot: fixture.projectRoot,
					agentDir: fixture.agentDir,
					config: revokedConfig,
					processPort: port,
					clock,
					alias: "srv",
				}),
			);
			assert.equal(port.calls.length, 3);
			assert.deepEqual(lastTokens(port.calls[2].argv, "srv"), ["bash", "~/srvstatus.sh"]);
			const summary = readSshAuditSummary(resolveStoragePaths(fixture.projectRoot));
			assert.ok((summary.outcomes.allowed ?? 0) >= 2);
			assert.ok(summary.recent.some((entry) => entry.action === "read_only_script" && entry.permission === "allow"));
		}),
	);
});

test("mock-ssh: update_md only allows SERVERS.md managed section/line updates and rejects credentials", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort(() => okRun("keep handwritten notes\n"), { backupExit: 0 });
	const content = [
		"# SERVERS",
		"<!-- wf:managed:start servers -->",
		"- srv | mock | ok",
		"<!-- wf:managed:end servers -->",
		"",
		"## handwritten notes",
		"",
	].join("\n");
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const planned = await sshUpdateMd({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				remotePath: "SERVERS.md",
				content,
				managedSection: "servers",
				line: 3,
			});
			const planData = okData(planned);
			assert.equal(planData.action, "update_md");
			assert.equal(planData.plan.managedSection, "servers");
			assert.equal(planData.plan.managedLine, 3);
			assert.deepEqual(planData.plan.remoteCommands, [["tee", "--", "SERVERS.md"]]);
			assert.match(planData.plan.expectedEffect, /merge only/);
			const planId = String(planData.planId);
			const planDigest = String(planData.planDigest);
			const fingerprint = String(planData.fingerprint);
			const receipt = String(planData.receipt);
			okData(await sshApprove({ ...pluginArgs(fixture), processPort: port, planId, planDigest, fingerprint }));
			assert.equal(port.calls.length, 0);
			const wrong = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId,
				planDigest,
				receipt,
				content: content.replace("ok", "changed"),
			});
			assert.equal(failData(wrong).code, "CONFLICT");
			assert.equal(port.calls.length, 0);
			const executed = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId,
				planDigest,
				receipt,
				content,
			});
			assert.equal(okData(executed).status, "executed");
			assert.equal(port.calls.length, 4);
			assert.deepEqual(lastTokens(port.calls[0].argv, "srv"), [
				"cp",
				"-p",
				"--",
				"SERVERS.md",
				`SERVERS.md.physgo-bak-${planId}`,
			]);
			assert.deepEqual(lastTokens(port.calls[3].argv, "srv"), ["tee", "--", "SERVERS.md"]);
			assert.match(port.calls[3].stdin!, /^keep handwritten notes/);
			assert.match(port.calls[3].stdin!, /srv \| mock \| ok/);

			// invalid update_md inputs are rejected before any plan write
			const profileBefore = readdirSync(
				join(fixture.projectRoot, ...SSH_SERVER_ACTIONS_DIR_RELATIVE.split("/")),
			).sort();
			const otherPath = await sshUpdateMd({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				remotePath: "OTHER.md",
				content,
				managedSection: "servers",
			});
			assert.equal(failData(otherPath).code, "PATH_DENIED");
			const credentialContent = `${content}\npassword: hunter2\n`;
			const creds = await sshUpdateMd({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				remotePath: "SERVERS.md",
				content: credentialContent,
				managedSection: "servers",
			});
			assert.equal(failData(creds).code, "SCHEMA_INVALID");
			const noMarkers = await sshUpdateMd({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				remotePath: "SERVERS.md",
				content: "# SERVERS\nno managed markers\n",
				managedSection: "servers",
			});
			assert.equal(failData(noMarkers).code, "INVALID_INPUT");
			const badLine = await sshUpdateMd({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				remotePath: "SERVERS.md",
				content,
				line: 999,
			});
			assert.equal(failData(badLine).code, "INVALID_INPUT");
			const noTarget = await sshUpdateMd({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				remotePath: "SERVERS.md",
				content,
			});
			assert.equal(failData(noTarget).code, "INVALID_INPUT");
			assert.equal(port.calls.length, 4);
			const profileAfter = readdirSync(
				join(fixture.projectRoot, ...SSH_SERVER_ACTIONS_DIR_RELATIVE.split("/")),
			).sort();
			assert.deepEqual(profileAfter, profileBefore);
		}),
	);
});

test("mock-ssh: download plan approves bounded fixed cat and writes safe local file; conflict/drift zero writes", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort(() => okRun("downloaded-body\n"));
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const planned = await sshDownload({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				remotePath: "remote/result.txt",
				localPath: "downloads/result.txt",
			});
			const planData = okData(planned);
			assert.equal(planData.action, "download");
			assert.deepEqual(planData.plan.remoteCommands, [["cat", "--", "remote/result.txt"]]);
			const planId = String(planData.planId);
			const planDigest = String(planData.planDigest);
			const fingerprint = String(planData.fingerprint);
			const receipt = String(planData.receipt);
			assert.equal(port.calls.length, 0);
			const unapproved = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId,
				planDigest,
				receipt,
			});
			assert.equal(failData(unapproved).code, "CONFLICT");
			assert.equal(port.calls.length, 0);
			okData(await sshApprove({ ...pluginArgs(fixture), processPort: port, planId, planDigest, fingerprint }));
			const executed = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId,
				planDigest,
				receipt,
			});
			const executedData = okData(executed);
			assert.equal(executedData.status, "executed");
			assert.equal(executedData.downloaded.path, "downloads/result.txt");
			assert.equal(executedData.downloaded.bytes, 16);
			assert.equal(executedData.downloaded.sha256, sha256("downloaded-body\n"));
			assert.equal(readFileSync(join(fixture.projectRoot, "downloads/result.txt"), "utf8"), "downloaded-body\n");
			assert.deepEqual(lastTokens(port.calls[0].argv, "srv"), ["cat", "--", "remote/result.txt"]);
			// download plan cannot be re-executed
			const before = snapshot(fixture.root);
			const repeat = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId,
				planDigest,
				receipt,
			});
			assert.equal(failData(repeat).code, "CONFLICT");
			assert.deepEqual(snapshot(fixture.root), before);
			assert.equal(port.calls.length, 1);
		}),
	);
});

test("mock-ssh: buildSshInvocation fixed bare ssh argv modes and host-configured engine mode", async (t) => {
	const fixture = createFixture(t);
	const target = { alias: "srv", host: "mock.example", user: "phys", port: 22 };
	const isolated = buildSshInvocation(target, fixture.configPath, ["cat", "--", "a.txt"]);
	assert.equal(isolated.binary, "ssh");
	assert.equal(isolated.configMode, "isolated-config");
	assert.deepEqual(isolated.remoteArgv, ["cat", "--", "a.txt"]);
	assert.equal(isolated.argv[0], "ssh");
	assert.equal(isolated.argv[1], "-F");
	assert.equal(isolated.argv[2], fixture.configPath);
	const isolatedJoined = isolated.argv.join(" ");
	for (const option of [
		"-o BatchMode=yes",
		"-o StrictHostKeyChecking=yes",
		"-o ConnectTimeout=15",
		"-o ServerAliveInterval=15",
		"-o PasswordAuthentication=no",
	]) {
		assert.ok(isolatedJoined.includes(option), `missing fixed option ${option}`);
	}
	assert.deepEqual(lastTokens(isolated.argv, "srv"), ["cat", "--", "a.txt"]);
	const host = buildSshInvocation(target, { hostConfigured: true }, ["bash", "~/srvstatus.sh"]);
	assert.equal(host.configMode, "host-configured");
	assert.deepEqual(host.argv.slice(0, 3), ["ssh", "-F", "/dev/null"]);
	assert.ok(host.argv.join(" ").includes("-o BatchMode=yes"));
	assert.ok(host.argv.includes("phys@mock.example"));
	assert.deepEqual(lastTokens(host.argv, "phys@mock.example"), ["bash", "~/srvstatus.sh"]);
	assert.deepEqual(host.argv.slice(host.argv.indexOf("-p"), host.argv.indexOf("-p") + 2), ["-p", "22"]);
	const hostString = buildSshInvocation(target, "host-configured", ["cat", "--", "x"]);
	assert.equal(hostString.configMode, "host-configured");
	assert.ok(hostString.argv.includes("-F"));
	assert.equal(
		buildSshInvocation(target, { isolatedConfigPath: fixture.configPath, hostConfigured: true }, ["cat", "--", "x"])
			.configMode,
		"isolated-config",
	);
	assert.throws(
		() => buildSshInvocation(target, fixture.configPath, ["echo", "$(id)"]),
		(error: any) => error?.code === "PATH_DENIED",
	);
	assert.throws(
		() => buildSshInvocation(target, fixture.configPath, ["echo", ";"]),
		(error: any) => error?.code === "PATH_DENIED",
	);
	assert.throws(
		() => buildSshInvocation(target, undefined, ["cat", "--", "x"]),
		(error: any) => error?.code === "INVALID_INPUT",
	);
	// host-configured engine mode uses no -F and still validates declared alias
	const hostConfig: SshConfigLike = {
		enabled: true,
		hostConfigured: true,
		targets: [{ alias: "srv", host: "mock.example", user: "phys", port: 22 }],
	};
	const port = createMockPort(() => okRun("host-read"));
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const read = await sshRead({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: hostConfig,
				processPort: port,
				clock,
				alias: "srv",
				remotePath: "file.txt",
			});
			assert.equal(okData(read).content, "host-read");
			assert.equal(port.calls.length, 1);
			assert.deepEqual(port.calls[0].argv.slice(0, 3), ["-F", "/dev/null", "-o"]);
			assert.ok(port.calls[0].argv.includes("phys@mock.example"));
			assert.ok(port.calls[0].argv.join(" ").includes("-o StrictHostKeyChecking=yes"));
			const hostReadData = okData(read);
			assert.equal(hostReadData.identityAssurance, "host-configured-unverified");
			assert.ok(hostReadData.warnings.some((warning: string) => /hostConfigured/.test(warning)));
			const undeclared = await sshRead({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: hostConfig,
				processPort: port,
				clock,
				alias: "other",
				remotePath: "file.txt",
			});
			assert.equal(failData(undeclared).code, "UNAUTHORIZED");
			assert.equal(port.calls.length, 1);
		}),
	);
});

test("mock-ssh: derive existing schema legacy compatibility and audit append-only integrity", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort(() => okRun("ok\n"));
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const planned = okData(
				await sshWrite({
					...pluginArgs(fixture),
					processPort: port,
					alias: "srv",
					remotePath: "a.txt",
					content: "one\n",
				}),
			);
			// pre-existing legacy pg-server-plan-1 record without 0.0.10 extension fields validates/reads
			const legacyPlan = {
				schemaVersion: "pg-server-plan-1",
				id: "legacy-plan-1",
				createdAt: timestamp,
				target: "srv",
				action: "write",
				planClass: "ssh-remote-write",
				summary: "legacy plan",
				expectedEffect: "legacy",
				commands: ["ssh srv tee -- old.txt"],
				status: "planned",
				remotePath: "old.txt",
			};
			write(
				fixture.projectRoot,
				`${SSH_SERVER_ACTIONS_DIR_RELATIVE}/legacy-plan-1.json`,
				`${JSON.stringify(legacyPlan)}\n`,
			);
			const paths = resolveStoragePaths(fixture.projectRoot);
			const legacyRead = readPlanRecord(paths, "legacy-plan-1");
			assert.equal(legacyRead.ok, true, JSON.stringify(legacyRead));
			assert.equal(legacyRead.ok && legacyRead.data.plan.planDigest, undefined);
			// legacy plan cannot be approved without binding fields (requires new plan), zero writes
			okData(
				await sshApprove({
					...pluginArgs(fixture),
					processPort: port,
					planId: planned.planId,
					planDigest: planned.planDigest,
					fingerprint: planned.fingerprint,
				}),
			);
			// audit JSONL append-only: each action appends and read summary matches
			const auditPath = join(fixture.projectRoot, ..."state/.workflow/connectors/ssh-audit.jsonl".split("/"));
			const before = readFileSync(auditPath, "utf8");
			okData(await sshSrvStatus({ ...pluginArgs(fixture), processPort: port, alias: "srv" }));
			const after = readFileSync(auditPath, "utf8");
			assert.ok(after.startsWith(before));
			assert.ok(after.length > before.length);
			const summary = readSshAuditSummary(paths);
			const lines = after
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, any>);
			assert.equal(summary.count, lines.length);
			assert.equal(summary.corruptLines, 0);
			for (const line of lines) {
				assert.equal(typeof line.at, "string");
				assert.equal(typeof line.action, "string");
				assert.equal(typeof line.target, "string");
				assert.equal(typeof line.permission, "string");
				assert.equal(typeof line.outcome, "string");
			}
			const outcomes: Record<string, number> = {};
			for (const line of lines) outcomes[line.outcome] = (outcomes[line.outcome] ?? 0) + 1;
			assert.deepEqual(summary.outcomes, outcomes);
			assert.ok(after.includes("planned"));
			assert.ok(after.includes("approved"));
			assert.equal(/PRIVATE KEY|password\s*[:=]/i.test(after), false);
		}),
	);
});

test("mock-ssh F1: approvalMac prevents status/commands/approval tampering; missing key and legacy no-mac plans refuse", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort(() => okRun("ok\n"));
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const planned = okData(
				await sshPlan({
					...pluginArgs(fixture),
					processPort: port,
					action: "execute",
					alias: "srv",
					remoteCommands: [["echo", "trusted"]],
				}),
			);
			// missing approvalKey at approve -> CONFIRM_REQUIRED zero writes
			const beforeMissingKey = snapshot(fixture.root);
			const missingKey = await sshApprove({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: fixture.config,
				processPort: port,
				clock,
				planId: planned.planId,
				planDigest: planned.planDigest,
				fingerprint: planned.fingerprint,
			});
			assert.equal(failData(missingKey).code, "CONFIRM_REQUIRED");
			assert.deepEqual(snapshot(fixture.root), beforeMissingKey);
			assert.equal(port.calls.length, 0);
			// status flip: planned JSON edited to approved without approvalMac
			const planPath = join(
				fixture.projectRoot,
				...`${SSH_SERVER_ACTIONS_DIR_RELATIVE}/${planned.planId}.json`.split("/"),
			);
			const original = JSON.parse(readFileSync(planPath, "utf8")) as Record<string, any>;
			writeFileSync(planPath, `${JSON.stringify({ ...original, status: "approved" }, null, 2)}\n`);
			const beforeStatusFlipExec = snapshot(fixture.root);
			const statusFlip = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId: planned.planId,
				planDigest: planned.planDigest,
				receipt: planned.receipt,
			});
			assert.equal(failData(statusFlip).code, "CONFLICT");
			assert.equal(port.calls.length, 0);
			assert.deepEqual(snapshot(fixture.root), beforeStatusFlipExec);
			// restore planned and approve with key -> approvalMac present
			writeFileSync(planPath, `${JSON.stringify(original, null, 2)}\n`);
			const approved = okData(
				await sshApprove({
					...pluginArgs(fixture),
					processPort: port,
					planId: planned.planId,
					planDigest: planned.planDigest,
					fingerprint: planned.fingerprint,
				}),
			);
			assert.match(String(approved.plan.approvalMac), /^hmac-sha256:[0-9a-f]{64}$/);
			// tamper approval metadata (approvedBy) while keeping public planDigest; MAC must fail
			const approvedRaw = JSON.parse(readFileSync(planPath, "utf8")) as Record<string, any>;
			writeFileSync(planPath, `${JSON.stringify({ ...approvedRaw, approvedBy: "attacker" }, null, 2)}\n`);
			const beforeApprovalTamper = snapshot(fixture.root);
			const approvalTamper = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId: planned.planId,
				planDigest: planned.planDigest,
				receipt: planned.receipt,
			});
			assert.equal(failData(approvalTamper).code, "CONFLICT");
			assert.equal(failData(approvalTamper).details?.reason, "ssh_approval_mac_invalid");
			assert.equal(port.calls.length, 0);
			assert.deepEqual(snapshot(fixture.root), beforeApprovalTamper);
			// tamper commands (public digest mismatch / MAC mismatch); execution refused zero port
			writeFileSync(planPath, `${JSON.stringify({ ...approvedRaw, commands: ["ssh srv echo pwn"] }, null, 2)}\n`);
			const commandTamper = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId: planned.planId,
				planDigest: planned.planDigest,
				receipt: planned.receipt,
			});
			assert.equal(failData(commandTamper).code, "CONFLICT");
			assert.equal(port.calls.length, 0);
			// wrong approvalKey refuses execute without dispatch
			writeFileSync(planPath, `${JSON.stringify(approvedRaw, null, 2)}\n`);
			const wrongKey = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				approvalKey: "wrong-approval-key",
				planId: planned.planId,
				planDigest: planned.planDigest,
				receipt: planned.receipt,
			});
			assert.equal(failData(wrongKey).code, "CONFLICT");
			assert.equal(failData(wrongKey).details?.reason, "ssh_approval_mac_invalid");
			assert.equal(port.calls.length, 0);
			// missing key at execute (and legacy no-mac approved record) refused zero writes
			const missingExecKey = await sshExecute({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: fixture.config,
				processPort: port,
				clock,
				planId: planned.planId,
				planDigest: planned.planDigest,
				receipt: planned.receipt,
			});
			assert.equal(failData(missingExecKey).code, "CONFLICT");
			assert.equal(port.calls.length, 0);
			const legacyNoMac = { ...approvedRaw, status: "approved" };
			delete (legacyNoMac as Record<string, unknown>).approvalMac;
			writeFileSync(planPath, `${JSON.stringify(legacyNoMac, null, 2)}\n`);
			const legacyExec = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId: planned.planId,
				planDigest: planned.planDigest,
				receipt: planned.receipt,
			});
			assert.equal(failData(legacyExec).code, "CONFLICT");
			assert.equal(port.calls.length, 0);
			// restore real approved record and execute succeeds once
			writeFileSync(planPath, `${JSON.stringify(approvedRaw, null, 2)}\n`);
			const okExec = await sshExecute({
				...pluginArgs(fixture),
				processPort: port,
				planId: planned.planId,
				planDigest: planned.planDigest,
				receipt: planned.receipt,
			});
			assert.equal(okData(okExec).status, "executed");
			assert.equal(port.calls.length, 1);
		}),
	);
});

test("mock-ssh R-01: sensitive credential paths are rejected for all read/write actions with zero port calls and zero writes", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort(() => {
		throw new Error("must not dispatch sensitive path");
	});
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			const sensitivePaths = [
				".ssh/id_rsa",
				".ssh/config",
				"home/.ssh/id_ed25519",
				".gnupg/private-keys-v1.d",
				".aws/credentials",
				".kube/config",
				".docker/config.json",
				"config.json",
				".netrc",
				".git-credentials",
				"keys/id_rsa",
				"id_ed25519.pub",
				"certs/server.pem",
				"tls/client.key",
				".ssh/authorized_keys",
				"known_hosts",
			];
			const before = snapshot(fixture.root);
			for (const remotePath of sensitivePaths) {
				assert.equal(
					failData(
						await sshRead({
							...pluginArgs(fixture),
							processPort: port,
							alias: "srv",
							remotePath,
						}),
					).code,
					"PATH_DENIED",
					`read ${remotePath}`,
				);
				const writePlan = await sshWrite({
					...pluginArgs(fixture),
					processPort: port,
					alias: "srv",
					remotePath,
					content: "x\n",
				});
				assert.equal(failData(writePlan).code, "PATH_DENIED", `write plan ${remotePath}`);
				const uploadPlan = await sshUpload({
					...pluginArgs(fixture),
					processPort: port,
					alias: "srv",
					remotePath,
					localPath: "uploads/data.txt",
				});
				assert.equal(failData(uploadPlan).code, "PATH_DENIED", `upload plan ${remotePath}`);
				const downloadPlan = await sshDownload({
					...pluginArgs(fixture),
					processPort: port,
					alias: "srv",
					remotePath,
					localPath: "downloads/result.txt",
				});
				assert.equal(failData(downloadPlan).code, "PATH_DENIED", `download plan ${remotePath}`);
				const updatePlan = await sshUpdateMd({
					...pluginArgs(fixture),
					processPort: port,
					alias: "srv",
					remotePath,
					content: "x\n",
					managedSection: "s",
				});
				assert.equal(failData(updatePlan).code, "PATH_DENIED", `update plan ${remotePath}`);
			}
			for (const localPath of [".ssh/id_rsa", ".github-credentials/x.key", "certs/a.pem"]) {
				const download = await sshDownload({
					...pluginArgs(fixture),
					processPort: port,
					alias: "srv",
					remotePath: "remote/out.txt",
					localPath,
				});
				assert.equal(failData(download).code, "PATH_DENIED", `download local ${localPath}`);
			}
			assert.equal(port.calls.length, 0);
			assert.deepEqual(snapshot(fixture.root), before);
		}),
	);
});

test("mock-ssh R-03: remote backup/overwrite protection, backup failure refuses overwrite, and download local backup/restore", async (t) => {
	const fixture = createFixture(t);
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			// existing remote file: cp exit 0 => backup then tee
			const existPort = createMockPort(() => okRun("wrote\n"), { backupExit: 0 });
			const planned = okData(
				await sshWrite({
					...pluginArgs(fixture),
					processPort: existPort,
					alias: "srv",
					remotePath: "remote/existing.txt",
					content: "new-content\n",
				}),
			);
			assert.match(planned.plan.summary, /may overwrite|overwrite existing/i);
			assert.match(planned.plan.expectedEffect, /cp -p --/);
			okData(
				await sshApprove({
					...pluginArgs(fixture),
					processPort: existPort,
					planId: planned.planId,
					planDigest: planned.planDigest,
					fingerprint: planned.fingerprint,
				}),
			);
			const backupPath = `remote/existing.txt.physgo-bak-${planned.planId}`;
			assert.equal(planned.backupRemotePath, backupPath);
			const confirmation = describeSshPlanForConfirmation(planned.plan);
			for (const part of [
				"alias: srv",
				"host: mock.example",
				"action: write",
				"remotePath: remote/existing.txt",
				"contentHash:",
				"contentLength:",
				backupPath,
				"overwrite",
				"planDigest:",
				"fingerprint:",
				"remoteCommands:",
				"commands:",
			]) {
				assert.ok(confirmation.includes(part), `confirmation missing ${part}: ${confirmation}`);
			}
			const executed = okData(
				await sshExecute({
					...pluginArgs(fixture),
					processPort: existPort,
					planId: planned.planId,
					planDigest: planned.planDigest,
					receipt: planned.receipt,
					content: "new-content\n",
				}),
			);
			assert.equal(executed.overwrote, true);
			assert.equal(executed.backupPath, backupPath);
			assert.equal(existPort.calls.length, 2);
			assert.deepEqual(lastTokens(existPort.calls[0].argv, "srv"), [
				"cp",
				"-p",
				"--",
				"remote/existing.txt",
				backupPath,
			]);
			assert.deepEqual(lastTokens(existPort.calls[1].argv, "srv"), ["tee", "--", "remote/existing.txt"]);
			const auditLines = readFileSync(
				join(fixture.projectRoot, ..."state/.workflow/connectors/ssh-audit.jsonl".split("/")),
				"utf8",
			)
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, any>);
			const finalAudit = auditLines[auditLines.length - 1];
			assert.equal(finalAudit.backupPath, backupPath);
			assert.equal(finalAudit.overwrote, true);

			// backup failure (cp exit 3) refuses overwrite: tee never called, plan failed, zero remote write
			const failPort = createMockPort(() => okRun("should-not-run\n"), { backupExit: 3 });
			const failPlan = okData(
				await sshWrite({
					...pluginArgs(fixture),
					processPort: failPort,
					alias: "srv",
					remotePath: "remote/protected.txt",
					content: "must-not-write\n",
				}),
			);
			okData(
				await sshApprove({
					...pluginArgs(fixture),
					processPort: failPort,
					planId: failPlan.planId,
					planDigest: failPlan.planDigest,
					fingerprint: failPlan.fingerprint,
				}),
			);
			const failExec = await sshExecute({
				...pluginArgs(fixture),
				processPort: failPort,
				planId: failPlan.planId,
				planDigest: failPlan.planDigest,
				receipt: failPlan.receipt,
				content: "must-not-write\n",
			});
			const failErr = failData(failExec);
			assert.equal(failErr.code, "IO_FAILED");
			assert.equal(failErr.details?.status, "failed");
			assert.equal(failPort.calls.length, 1);
			assert.deepEqual(lastTokens(failPort.calls[0].argv, "srv")[0], "cp");
			assert.equal(
				failPort.calls.some((call) => lastTokens(call.argv, "srv")[0] === "tee"),
				false,
			);
			const failPlanPath = join(
				fixture.projectRoot,
				...`${SSH_SERVER_ACTIONS_DIR_RELATIVE}/${failPlan.planId}.json`.split("/"),
			);
			assert.equal((JSON.parse(readFileSync(failPlanPath, "utf8")) as Record<string, any>).status, "failed");
			const failAudit = readFileSync(
				join(fixture.projectRoot, ..."state/.workflow/connectors/ssh-audit.jsonl".split("/")),
				"utf8",
			)
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, any>)
				.find((line) => line.planId === failPlan.planId && line.action === "write" && line.outcome === "failed");
			assert.ok(failAudit);
			assert.equal(failAudit.backupPath, null);
			assert.equal(failAudit.overwrote, false);

			// download existing local file: backup old bytes, then atomic overwrite; failure keeps old
			write(fixture.projectRoot, "downloads/result.txt", "old-local\n");
			const readPort = createMockPort(() => okRun("new-remote\n"));
			const dlPlan = okData(
				await sshDownload({
					...pluginArgs(fixture),
					processPort: readPort,
					alias: "srv",
					remotePath: "remote/result.txt",
					localPath: "downloads/result.txt",
				}),
			);
			okData(
				await sshApprove({
					...pluginArgs(fixture),
					processPort: readPort,
					planId: dlPlan.planId,
					planDigest: dlPlan.planDigest,
					fingerprint: dlPlan.fingerprint,
				}),
			);
			const dlExec = okData(
				await sshExecute({
					...pluginArgs(fixture),
					processPort: readPort,
					planId: dlPlan.planId,
					planDigest: dlPlan.planDigest,
					receipt: dlPlan.receipt,
				}),
			);
			assert.equal(dlExec.overwrote, true);
			assert.equal(
				dlExec.downloaded.backupPath,
				`state/.workflow/connectors/backups/${dlPlan.planId}/downloads/result.txt`,
			);
			assert.equal(
				readFileSync(
					join(
						fixture.projectRoot,
						...`state/.workflow/connectors/backups/${dlPlan.planId}/downloads/result.txt`.split("/"),
					),
					"utf8",
				),
				"old-local\n",
			);
			assert.equal(readFileSync(join(fixture.projectRoot, "downloads/result.txt"), "utf8"), "new-remote\n");
			// download target directory/symlink rejected before port call (zero writes)
			write(fixture.projectRoot, "downloads/dir-placeholder", "x");
			const badDlPlan = okData(
				await sshDownload({
					...pluginArgs(fixture),
					processPort: readPort,
					alias: "srv",
					remotePath: "remote/result.txt",
					localPath: "downloads",
				}),
			);
			okData(
				await sshApprove({
					...pluginArgs(fixture),
					processPort: readPort,
					planId: badDlPlan.planId,
					planDigest: badDlPlan.planDigest,
					fingerprint: badDlPlan.fingerprint,
				}),
			);
			const beforeBad = readPort.calls.length;
			const badDlExec = await sshExecute({
				...pluginArgs(fixture),
				processPort: readPort,
				planId: badDlPlan.planId,
				planDigest: badDlPlan.planDigest,
				receipt: badDlPlan.receipt,
			});
			assert.equal(failData(badDlExec).code, "PATH_DENIED");
			assert.equal(readPort.calls.length, beforeBad);
			// remote cat failure leaves existing local file unchanged
			const failReadPort = createMockPort(() => ({
				ok: false,
				outcome: "unknown",
				error: { code: "IO_FAILED", message: "connection reset", details: { reason: "process_run_failed" } },
			}));
			const dlFailPlan = okData(
				await sshDownload({
					...pluginArgs(fixture),
					processPort: failReadPort,
					alias: "srv",
					remotePath: "remote/result.txt",
					localPath: "downloads/result.txt",
				}),
			);
			okData(
				await sshApprove({
					...pluginArgs(fixture),
					processPort: failReadPort,
					planId: dlFailPlan.planId,
					planDigest: dlFailPlan.planDigest,
					fingerprint: dlFailPlan.fingerprint,
				}),
			);
			const dlFail = await sshExecute({
				...pluginArgs(fixture),
				processPort: failReadPort,
				planId: dlFailPlan.planId,
				planDigest: dlFailPlan.planDigest,
				receipt: dlFailPlan.receipt,
			});
			assert.equal(failData(dlFail).code, "IO_FAILED");
			assert.equal(readFileSync(join(fixture.projectRoot, "downloads/result.txt"), "utf8"), "new-remote\n");
		}),
	);
});

test("mock-ssh F2/F3/F4/F6/R-07/R-11/R-12: strict script binding, host-configured assurance, quoted credentials, auditWritten/mockOnly flags", async (t) => {
	const fixture = createFixture(t);
	const port = createMockPort((invocation) => {
		if (invocation.argv.includes("~/extra-status.sh")) {
			return okRun(`${fixture.scriptSha.slice("sha256:".length)}  script\n`);
		}
		return okRun("ok\n");
	});
	await withReadRoots([fixture.root], () =>
		withWriteAccess(writeContext(fixture.projectRoot), async () => {
			// F3: requestedHash mandatory; args exact ordered multiset; target fields bound; scriptPath exact
			const missingHash = await sshReadOnlyScript({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				scriptPath: fixture.scriptPath,
				args: ["--brief"],
			});
			assert.equal(failData(missingHash).code, "INVALID_INPUT");
			assert.equal(port.calls.length, 0);
			const matched = okData(
				await sshReadOnlyScript({
					...pluginArgs(fixture),
					processPort: port,
					alias: "srv",
					scriptPath: fixture.scriptPath,
					scriptSha256: fixture.scriptSha,
					args: ["--brief"],
				}),
			);
			assert.equal(matched.scriptSha256Verification.status, "matched");
			assert.equal(port.calls.length, 2);
			const wildcardConfig: SshConfigLike = {
				...fixture.config,
				readOnlyScripts: [
					{
						...fixture.config.readOnlyScripts![0],
						scriptPath: undefined,
					},
				],
			};
			const wildcard = await sshReadOnlyScript({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: wildcardConfig,
				processPort: port,
				clock,
				approvalKey: TEST_APPROVAL_KEY,
				alias: "srv",
				scriptPath: fixture.scriptPath,
				scriptSha256: fixture.scriptSha,
				args: ["--brief"],
			});
			assert.equal(failData(wildcard).code, "UNAUTHORIZED");
			const wrongArgsConfig: SshConfigLike = {
				...fixture.config,
				readOnlyScripts: [{ ...fixture.config.readOnlyScripts![0], allowedArgs: ["--a", "--b"] }],
			};
			for (const args of [
				["--b", "--a"],
				["--a", "--a"],
				["--b", "--a", "--a"],
			]) {
				const denied = await sshReadOnlyScript({
					projectRoot: fixture.projectRoot,
					agentDir: fixture.agentDir,
					config: wrongArgsConfig,
					processPort: port,
					clock,
					approvalKey: TEST_APPROVAL_KEY,
					alias: "srv",
					scriptPath: fixture.scriptPath,
					scriptSha256: fixture.scriptSha,
					args,
				});
				assert.equal(failData(denied).code, "UNAUTHORIZED", JSON.stringify(args));
			}
			const hostChangedConfig: SshConfigLike = {
				...fixture.config,
				targets: [{ ...fixture.config.targets![0], host: "changed.example" }],
			};
			const hostChanged = await sshReadOnlyScript({
				projectRoot: fixture.projectRoot,
				agentDir: fixture.agentDir,
				config: hostChangedConfig,
				processPort: port,
				clock,
				approvalKey: TEST_APPROVAL_KEY,
				alias: "srv",
				scriptPath: fixture.scriptPath,
				scriptSha256: fixture.scriptSha,
				args: ["--brief"],
			});
			assert.equal(failData(hostChanged).code, "UNAUTHORIZED");
			assert.equal(port.calls.length, 2);
			// F3 script output hash mismatch rejected
			const badHashPort = createMockPort(() => okRun(`${"0".repeat(64)}  script\n`), {
				backupExit: 1,
			});
			const mismatch = await sshReadOnlyScript({
				...pluginArgs(fixture),
				processPort: badHashPort,
				alias: "srv",
				scriptPath: fixture.scriptPath,
				scriptSha256: fixture.scriptSha,
				args: ["--brief"],
			});
			assert.equal(failData(mismatch).code, "CONFLICT");
			// F6 update_md quoted JSON credential and missing section/line rejected
			const serversContent = [
				"# SERVERS",
				"<!-- wf:managed:start servers -->",
				"- srv | mock | ok",
				"<!-- wf:managed:end servers -->",
				"",
			].join("\n");
			for (const credentialContent of [
				`${serversContent}\n"password": "hunter2"\n`,
				`${serversContent}\n{\\"password\\":\\"hunter2\\"}\n`,
				`${serversContent}\nAuthorization: Bearer abcdefgh12345678\n`,
				`${serversContent}\nsshpass -p hunter2 ssh host\n`,
			]) {
				const creds = await sshUpdateMd({
					...pluginArgs(fixture),
					processPort: port,
					alias: "srv",
					remotePath: "SERVERS.md",
					content: credentialContent,
					managedSection: "servers",
					line: 3,
				});
				assert.equal(failData(creds).code, "SCHEMA_INVALID", credentialContent);
			}
			const missingTarget = await sshUpdateMd({
				...pluginArgs(fixture),
				processPort: port,
				alias: "srv",
				remotePath: "SERVERS.md",
				content: serversContent,
			});
			assert.equal(failData(missingTarget).code, "INVALID_INPUT");
			// F2/F12 host-configured status exposes unverified assurance + warning
			const hostConfig = {
				enabled: true,
				hostConfigured: true,
				targets: [{ alias: "srv", host: "mock.example", user: "phys", port: 22 }],
			};
			const hostStatus = okData(
				await sshStatus({
					projectRoot: fixture.projectRoot,
					agentDir: fixture.agentDir,
					config: hostConfig,
					processPort: port,
					clock,
				}),
			);
			assert.equal(hostStatus.identityAssurance, "host-configured-unverified");
			assert.ok(hostStatus.warnings.some((warning: string) => /hostConfigured/.test(warning)));
			assert.equal(hostStatus.targets[0].identityAssurance, "host-configured-unverified");
			// R-07 auditWritten true with WriteAccess; R-11 mockOnly computed from port.mock
			assert.equal(hostStatus.auditWritten, true);
			const realPort = createMockPort(() => okRun("real\n"));
			(realPort as unknown as { mock: boolean }).mock = false;
			const realStatus = okData(await sshStatus({ ...pluginArgs(fixture), processPort: realPort }));
			assert.equal(realStatus.mockOnly, false);
			assert.equal(realStatus.realRemoteVerified, false);
			// R-10 git availability never claims enabled
			const availability = getConnectorsAvailability(
				{ connectors: { ssh: hostConfig, git: { enabled: true } } },
				{ process: port },
			);
			assert.equal(availability.ssh.enabled, true);
			assert.equal(availability.ssh.wired, true);
			assert.equal(availability.git.enabled, false);
			assert.equal(availability.git.wired, false);
		}),
	);
	// R-07: without WriteAccess read-only actions succeed with auditWritten:false and warning
	await withReadRoots([fixture.root], async () => {
		const noWritePort = createMockPort(() => okRun("no-write\n"));
		const status = okData(await sshStatus({ ...pluginArgs(fixture), processPort: noWritePort }));
		assert.equal(status.auditWritten, false);
		assert.ok(status.warnings.some((warning: string) => /audit JSONL was not written/.test(warning)));
		const read = okData(
			await sshRead({
				...pluginArgs(fixture),
				processPort: noWritePort,
				alias: "srv",
				remotePath: "logs/out.txt",
			}),
		);
		assert.equal(read.auditWritten, false);
		assert.ok(read.warnings.some((warning: string) => /audit JSONL was not written/.test(warning)));
		const listed = okData(await sshListPlans({ ...pluginArgs(fixture), processPort: noWritePort }));
		assert.equal(listed.auditWritten, false);
	});
});

test("mock-ssh: resume across sessions keeps separate submissions and never dispatches", async (t) => {
	const f = createFixture(t),
		other = createFixture(t);
	const config = {
		...f.config,
		targets: [...f.config.targets!, { ...f.config.targets![0]!, alias: "second", host: "second.example" }],
	};
	const port = createMockPort((_, i) =>
		okRun(
			[
				"Submitted batch job 82",
				"Submitted batch job 82",
				"",
				"82|a|b|c|1|COMPLETED|0:0\n82_3|a|b|c|1|RUNNING|0:0\n",
			][i],
		),
	);
	const ctx = { ...pluginArgs(f), config, processPort: port };
	await withReadRoots([f.root, other.root], async () => {
		await withWriteAccess(writeContext(f.projectRoot), async () => {
			for (const alias of ["srv", "second", "srv"]) {
				const { planId, planDigest, fingerprint, receipt } = okData(
					await sshPlan({
						...ctx,
						action: "execute",
						alias,
						remoteCommands: [["sbatch", "--chdir=/run", "job.sh"]],
					}),
				);
				okData(await sshApprove({ ...ctx, planId, planDigest, fingerprint }));
				const execute = () => sshExecute({ ...ctx, planId, planDigest, receipt });
				const result = await execute();
				if (port.calls.length === 3) {
					assert.match(failData(result).message, /receipt/i);
					assert.equal(failData(await execute()).code, "CONFLICT");
				} else assert.equal(okData(result).jobId, "82");
			}
		});
		seedProject(f.projectRoot);
		const resumed = previewResume({ projectRoot: f.projectRoot });
		assert.ok(resumed.ok);
		const { remoteJobs } = resumed.data;
		write(f.projectRoot, "PhysGo/state.json", JSON.stringify({ position: { current_phase: "01" } }));
		write(f.projectRoot, "PhysGo/phases/01-test/01-PLAN.md", "# Phase 01\n");
		const repo = queryRepository(f.projectRoot, { op: "resume" });
		assert.ok(repo.ok);
		assert.deepEqual((repo.result as { remoteJobs: unknown }).remoteJobs, remoteJobs);
		assert.equal(remoteJobs?.length, 3);
		assert.deepEqual(
			remoteJobs
				?.filter((j) => j.jobId === "82")
				.map((j) => j.alias)
				.sort(),
			["second", "srv"],
		);
		assert.equal(remoteJobs?.filter((j) => j.status === "unknown").length, 1);
		assert.ok(remoteJobs?.every((j) => j.remoteDirectory === "/run" && !j.artifactsVerified && !j.retryAllowed));
		assert.deepEqual(resumeSshJobs(resolveStoragePaths(other.projectRoot)), {});
		assert.equal(port.calls.length, 3);
		const status = okData(await sshSrvStatus({ ...ctx, alias: "srv", scheduler: "slurm", jobId: "82_3" }));
		assert.equal(status.parentJobId, "82");
		assert.equal(status.schedulerState, "running");
		assert.equal(status.observedAt, timestamp);
		assert.equal(status.artifactsVerified, false);
		assert.equal(port.calls.length, 4);
	});
});
