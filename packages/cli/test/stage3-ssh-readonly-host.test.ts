import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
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
import { validateWorkflowConfig } from "../../features/workflow/src/host/config.ts";
import {
	SSH_APPROVAL_KEY_FILENAME,
	SSH_READONLY_REGISTRY_RELATIVE_PATH,
} from "../../features/workflow/src/host/ops/connector.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHost, type RuntimeHostOptions } from "../src/host.ts";

const READ = "workflow_read";
const APPLY = "workflow_apply";
const READONLY_ACTIONS = ["status", "list_plans", "srvstatus", "read", "readonly_script"] as const;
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
type Row = Record<string, any>;

interface Envelope {
	readonly ok: boolean;
	readonly op: string;
	readonly outcome: string;
	readonly readOnly: boolean;
	readonly write?: true;
	readonly result?: unknown;
	readonly error?: { readonly code: string; readonly message: string; readonly details?: Row };
	readonly warnings?: readonly string[];
}

function sha256Hex(value: Buffer | string): string {
	return createHash("sha256").update(value).digest("hex");
}

function sha256(value: Buffer | string): string {
	return `sha256:${sha256Hex(value)}`;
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

function createHostPort() {
	const calls: ValidatedProcessInvocation[] = [];
	let handler: (invocation: ValidatedProcessInvocation) => unknown = () => okRun();
	const port: HostProcessPort & { readonly calls: ValidatedProcessInvocation[] } = {
		kind: "process",
		mock: true,
		calls,
		async run(invocation) {
			calls.push({
				...invocation,
				argv: [...invocation.argv],
				env: { ...invocation.env },
			});
			return handler(invocation) as never;
		},
	};
	return {
		port,
		calls,
		setHandler(next: (invocation: ValidatedProcessInvocation) => unknown) {
			handler = next;
		},
	};
}

interface StaticScriptPayload {
	readonly alias: string;
	readonly scriptPath: string;
	readonly scriptSha256: string;
	readonly allowedArgs?: readonly string[];
	readonly description?: string;
}

interface OpenHostOptions {
	readonly ssh?:
		| false
		| {
				readonly enabled?: boolean;
				readonly hostConfigured?: boolean;
				readonly isolatedConfigPath?: string | null;
				readonly targets?: readonly Payload[];
				readonly readOnlyScripts?: readonly StaticScriptPayload[];
		  };
	readonly handler?: (invocation: ValidatedProcessInvocation) => unknown;
}

interface SshReadonlyHostFixture {
	readonly root: string;
	readonly cwd: string;
	readonly project: string;
	readonly agentDir: string;
	readonly configPath: string;
	readonly configFile: string;
	readonly port: ReturnType<typeof createHostPort>;
	readonly host: RuntimeHost;
	readonly state: {
		approvals: number;
		confirms: number;
		action: "approve" | "deny";
		readonly confirmBodies: string[];
	};
	readConnectors(payload?: Payload): Promise<ToolResult>;
	applyConnector(payload: Payload): Promise<ToolResult>;
	registryPath(): string;
	keyPath(): string;
	rewriteConfig(mutator: (config: Row) => void): void;
}

async function openHost(t: TestContext, options: OpenHostOptions = {}): Promise<SshReadonlyHostFixture> {
	const root = mkdtempSync(join(tmpdir(), "stage3-ssh-readonly-host-"));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const project = join(cwd, "project");
	const work = join(cwd, "work");
	const sshConfigDir = join(root, "ssh-config");
	for (const dir of [cwd, project, work, agentDir, homeDir, tmpDir, sshConfigDir]) mkdirSync(dir, { recursive: true });
	seedProject(project);
	const configPath = join(sshConfigDir, "isolated_config");
	writeFileSync(configPath, "Host mock-lab\n  HostName 127.0.0.1\n  User phys\n");
	const ssh =
		options.ssh === false
			? undefined
			: (() => {
					const hostConfigured = options.ssh?.hostConfigured === true;
					const isolatedConfigPath =
						hostConfigured || options.ssh?.isolatedConfigPath === null
							? undefined
							: (options.ssh?.isolatedConfigPath ?? configPath);
					return {
						enabled: options.ssh?.enabled ?? true,
						...(isolatedConfigPath !== undefined ? { isolatedConfigPath } : {}),
						...(hostConfigured || isolatedConfigPath === undefined ? { hostConfigured: true } : {}),
						targets: options.ssh?.targets ?? [
							{
								alias: "lab",
								host: "mock.lab.example",
								user: "phys",
								port: 22,
								description: "synthetic target",
							},
						],
						...(options.ssh?.readOnlyScripts !== undefined
							? { readOnlyScripts: options.ssh.readOnlyScripts }
							: {}),
					};
				})();
	const configFile = join(agentDir, "workflow.json");
	writeFileSync(
		configFile,
		JSON.stringify({
			schemaVersion: 3,
			projectRoot: project,
			...(ssh !== undefined ? { connectors: { ssh } } : {}),
		}),
	);
	const port = createHostPort();
	if (options.handler) port.setHandler(options.handler);
	const state: SshReadonlyHostFixture["state"] = {
		approvals: 0,
		confirms: 0,
		action: "approve",
		confirmBodies: [],
	};
	const hostOptions: RuntimeHostOptions = {
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir, PATH: "/usr/bin:/bin" },
		workflow: "local",
		workflowWriteRoot: work,
		workflowConnectorPorts: { process: port.port },
		session: { tools: [READ, APPLY] },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "synthetic ssh readonly host fixture" }),
		approvalPort: {
			async requestApproval(request) {
				state.approvals += 1;
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				assert.equal(request.kind, APPLY);
				assert.match(request.body ?? "", /Preview digest:/);
				state.confirms += 1;
				state.confirmBodies.push(request.body ?? "");
				return { requestId: request.requestId, action: state.action };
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
	const registryAbs = () => join(project, ...SSH_READONLY_REGISTRY_RELATIVE_PATH.split("/"));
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
			return host.runtime.executeTool(READ, { op: "inspect", payload: { target: "connectors", ...payload } });
		},
		applyConnector(payload: Payload) {
			return host.runtime.executeTool(APPLY, { op: "connector", payload: { connector: "ssh", ...payload } });
		},
		registryPath() {
			return registryAbs();
		},
		keyPath() {
			return join(agentDir, SSH_APPROVAL_KEY_FILENAME);
		},
		rewriteConfig(mutator: (config: Row) => void) {
			const config = JSON.parse(readFileSync(configFile, "utf8")) as Row;
			mutator(config);
			writeFileSync(configFile, JSON.stringify(config));
		},
	};
}

function remoteTail(argv: readonly string[]): string[] {
	const index = argv.indexOf("bash");
	assert.ok(index >= 0, `bash missing in argv ${argv.join(" ")}`);
	return argv.slice(index);
}

function readRegistry(fixture: SshReadonlyHostFixture): Row {
	return JSON.parse(readFileSync(fixture.registryPath(), "utf8")) as Row;
}

test("host SSH read-only script registry: confirmed register, 0600 ledger/readback, fixed argv inspect, mismatch/revoke/target/project drift reject with zero calls", async (t) => {
	const h = await openHost(t);
	const shaHex = "1".repeat(64);
	const scriptPath = "~/bin/check.sh";
	const args = ["--brief"];
	const registerPayload = {
		action: "register_readonly_script",
		alias: "lab",
		scriptPath,
		scriptSha256: shaHex,
		allowedArgs: args,
		description: "synthetic readonly check",
	};
	const before = snapshot(h.cwd);

	const summary0 = envelope(await h.readConnectors());
	assert.equal(summary0.ok, true, JSON.stringify(summary0).slice(0, 800));
	const summary0Data = summary0.result as Row;
	assert.equal(summary0Data.connectors.ssh.readOnlyScripts.count, 0);
	assert.deepEqual(summary0Data.connectors.ssh.readOnlyScripts.entries, []);
	assert.deepEqual(summary0Data.connectors.ssh.readOnlyActions, [...READONLY_ACTIONS]);
	assert.deepEqual(summary0Data.connectors.ssh.applyActions, [...APPLY_ACTIONS]);
	for (const action of ["readonly_script", "register_readonly_script", "revoke_readonly_script"]) {
		assert.ok((summary0Data.connectors.ssh.actions as string[]).includes(action), `missing action ${action}`);
	}
	assert.equal(h.port.calls.length, 0);
	assert.equal(h.state.confirms, 0);
	assert.deepEqual(snapshot(h.cwd), before);

	const unregistered = envelope(
		await h.readConnectors({
			connector: "ssh",
			action: "readonly_script",
			alias: "lab",
			scriptPath,
			scriptSha256: shaHex,
			args,
		}),
	);
	assert.equal(unregistered.ok, false);
	assert.match(unregistered.error?.code ?? "", /UNAUTHORIZED/);
	assert.equal(h.port.calls.length, 0);
	assert.equal(h.state.confirms, 0);
	assert.deepEqual(snapshot(h.cwd), before);

	// Denied registration confirmation writes nothing.
	h.state.action = "deny";
	const denied = envelope(await h.applyConnector(registerPayload));
	assert.equal(denied.ok, false);
	assert.equal(denied.error?.code, "USER_CANCELLED");
	assert.equal(h.state.confirms, 1);
	assert.equal(existsSync(h.registryPath()), false);
	assert.equal(h.port.calls.length, 0);
	assert.deepEqual(snapshot(h.cwd), before);

	// Confirmed registration writes only the 0600 host registry (no remote/process call).
	h.state.action = "approve";
	const registered = envelope(await h.applyConnector(registerPayload));
	assert.equal(registered.ok, true, JSON.stringify(registered).slice(0, 800));
	assert.equal(registered.outcome, "committed");
	assert.equal(h.state.confirms, 2);
	assert.equal(h.port.calls.length, 0);
	const regData = registered.result as Row;
	assert.match(regData.registrationId, /^sshrs-[0-9a-f]{16}$/);
	assert.equal(regData.scriptPath, scriptPath);
	assert.equal(regData.scriptSha256, `sha256:${shaHex}`);
	assert.deepEqual(regData.allowedArgs, args);
	assert.match(regData.targetFingerprint, /^sha256:[0-9a-f]{64}$/);
	assert.equal(regData.persisted, true);
	assert.equal(regData.mockOnly, true);
	assert.equal(regData.transport, "local-registry");
	assert.equal(regData.noRemoteExecution, true);
	assert.equal(regData.registryPath, SSH_READONLY_REGISTRY_RELATIVE_PATH);
	const registerBody = h.state.confirmBodies.at(-1) ?? "";
	assert.match(registerBody, /register_readonly_script preview/);
	assert.match(registerBody, /alias=lab host=mock\.lab\.example user=phys port=22/);
	assert.ok(registerBody.includes(`scriptPath: ${scriptPath}`));
	assert.ok(registerBody.includes(`scriptSha256: sha256:${shaHex}`));
	assert.match(registerBody, /writes only local host registry/);
	assert.equal(existsSync(h.registryPath()), true);
	assert.equal(lstatSync(h.registryPath()).mode & 0o777, 0o600);
	assert.equal(lstatSync(h.keyPath()).mode & 0o777, 0o600);
	assert.equal(lstatSync(h.keyPath()).size, 32);
	const ledger = readRegistry(h);
	assert.equal(ledger.schemaVersion, "pg-ssh-readonly-scripts-1");
	assert.equal(ledger.registrations.length, 1);
	const entry = ledger.registrations[0] as Row;
	assert.equal(entry.registrationId, regData.registrationId);
	assert.equal(entry.alias, "lab");
	assert.equal(entry.projectRoot, realpathSync(h.project));
	assert.equal(entry.host, "mock.lab.example");
	assert.equal(entry.user, "phys");
	assert.equal(entry.port, 22);
	assert.equal(entry.hostIdentity, null);
	assert.deepEqual(entry.options, []);
	assert.equal(entry.targetFingerprint, regData.targetFingerprint);
	assert.equal(entry.scriptPath, scriptPath);
	assert.equal(entry.scriptSha256, `sha256:${shaHex}`);
	assert.deepEqual(entry.allowedArgs, args);
	assert.equal(entry.description, "synthetic readonly check");
	assert.equal(entry.registeredBy, "user");
	assert.equal(typeof entry.registeredAt, "string");
	assert.equal(ledger.audit.length, 1);
	assert.equal((ledger.audit[0] as Row).action, "register");
	assert.equal(readFileSync(h.registryPath(), "utf8").includes("ssh-approval"), false);
	assert.equal(registerBody.includes(readFileSync(h.keyPath()).toString("hex")), false);

	// Duplicate without overwrite requires explicit overwrite and writes nothing.
	const beforeDuplicate = snapshot(h.cwd);
	const confirmsBeforeDuplicate = h.state.confirms;
	const duplicate = envelope(await h.applyConnector(registerPayload));
	assert.equal(duplicate.ok, false);
	assert.match(duplicate.error?.code ?? "", /CONFLICT/);
	assert.equal(h.state.confirms, confirmsBeforeDuplicate);
	assert.equal(h.port.calls.length, 0);
	assert.deepEqual(snapshot(h.cwd), beforeDuplicate);

	// Explicit overwrite updates the registry with backup + audit entry.
	const shaHex2 = "2".repeat(64);
	const overwritePayload = { ...registerPayload, scriptSha256: shaHex2, overwrite: true };
	const overwritten = envelope(await h.applyConnector(overwritePayload));
	assert.equal(overwritten.ok, true, JSON.stringify(overwritten).slice(0, 800));
	const overwrittenData = overwritten.result as Row;
	assert.equal(overwrittenData.overwritten, true);
	assert.equal(overwrittenData.previousSha256, `sha256:${shaHex}`);
	assert.equal(overwrittenData.registrationId, regData.registrationId);
	assert.equal(overwrittenData.scriptSha256, `sha256:${shaHex2}`);
	assert.match(overwrittenData.backupRelativePath, /readonly-scripts\.json$/);
	const backupAbs = join(h.project, ...String(overwrittenData.backupRelativePath).split("/"));
	assert.equal(existsSync(backupAbs), true);
	assert.equal(lstatSync(backupAbs).mode & 0o777, 0o600);
	const ledger2 = readRegistry(h);
	assert.equal(ledger2.registrations.length, 1);
	assert.equal((ledger2.registrations[0] as Row).scriptSha256, `sha256:${shaHex2}`);
	assert.equal(ledger2.audit.length, 2);
	assert.equal((ledger2.audit[1] as Row).previousSha256, `sha256:${shaHex}`);
	assert.equal(lstatSync(h.registryPath()).mode & 0o777, 0o600);

	// Inspect summary exposes active registry entry metadata (non-sensitive).
	const summary1 = envelope(await h.readConnectors());
	const summary1Ssh = (summary1.result as Row).connectors.ssh as Row;
	assert.equal(summary1Ssh.readOnlyScripts.count, 1);
	assert.equal(summary1Ssh.readOnlyScripts.staticCount, 0);
	assert.equal(summary1Ssh.readOnlyScripts.registeredCount, 1);
	assert.equal(summary1Ssh.readOnlyScripts.staleCount, 0);
	const summaryEntry = summary1Ssh.readOnlyScripts.entries[0] as Row;
	assert.equal(summaryEntry.source, "registry");
	assert.equal(summaryEntry.registrationId, regData.registrationId);
	assert.equal(summaryEntry.active, true);
	assert.equal(summaryEntry.scriptSha256, `sha256:${shaHex2}`);
	assert.equal(JSON.stringify(summary1Ssh.readOnlyScripts).includes("ssh-approval"), false);

	// Invalid/mismatched inspect payloads reject before any port call or confirmation.
	const beforeInspectDenied = snapshot(h.cwd);
	const confirmsBeforeInspectDenied = h.state.confirms;
	for (const payload of [
		{ connector: "ssh", action: "readonly_script", alias: "lab", scriptPath, args },
		{ connector: "ssh", action: "readonly_script", alias: "lab", scriptPath: "~/.ssh/id_rsa", scriptSha256: shaHex2 },
		{ connector: "ssh", action: "readonly_script", alias: "lab", scriptPath: "/abs/check.sh", scriptSha256: shaHex2 },
		{
			connector: "ssh",
			action: "readonly_script",
			alias: "lab",
			scriptPath,
			scriptSha256: shaHex2,
			args: ["--verbose"],
		},
		{ connector: "ssh", action: "readonly_script", alias: "lab", scriptPath, scriptSha256: shaHex2, args: [] },
		{ connector: "ssh", action: "readonly_script", alias: "lab", scriptPath, scriptSha256: shaHex, args },
		{ connector: "ssh", action: "readonly_script", alias: "nope", scriptPath, scriptSha256: shaHex2, args },
		{ connector: "ssh", action: "readonly_script", alias: "lab", scriptPath: "~/other.sh", scriptSha256: shaHex2 },
	] as const) {
		const rejected = envelope(await h.readConnectors(payload));
		assert.equal(rejected.ok, false, JSON.stringify(rejected).slice(0, 800));
		assert.match(rejected.error?.code ?? "", /INVALID_INPUT|PATH_DENIED|UNAUTHORIZED/);
		assert.equal(h.port.calls.length, 0);
		assert.equal(h.state.confirms, confirmsBeforeInspectDenied);
		assert.deepEqual(snapshot(h.cwd), beforeInspectDenied);
	}

	// Registered inspect uses fixed bash argv via the mock process port and reports mock/audit state.
	const beforeInspect = snapshot(h.cwd);
	const confirmsBeforeInspect = h.state.confirms;
	h.port.setHandler(() => okRun(`${shaHex2}  script\n`));
	const inspected = envelope(
		await h.readConnectors({
			connector: "ssh",
			action: "readonly_script",
			alias: "lab",
			scriptPath,
			scriptSha256: shaHex2,
			args,
		}),
	);
	assert.equal(inspected.ok, true, JSON.stringify(inspected).slice(0, 800));
	assert.equal(inspected.outcome, "read_only");
	const inspectData = inspected.result as Row;
	assert.equal(inspectData.connector, "ssh");
	assert.equal(inspectData.action, "readonly_script");
	assert.equal(inspectData.readOnly, true);
	assert.equal(inspectData.alias, "lab");
	assert.equal(inspectData.scriptPath, scriptPath);
	assert.equal(inspectData.scriptSha256, `sha256:${shaHex2}`);
	assert.deepEqual(inspectData.args, args);
	assert.deepEqual(inspectData.remoteArgv, ["bash", scriptPath, ...args]);
	assert.equal(inspectData.scriptSha256Verification.status, "matched");
	assert.equal(inspectData.mockOnly, true);
	assert.equal(inspectData.realRemoteVerified, false);
	assert.equal(inspectData.transport, "host-process-port");
	assert.equal(inspectData.identityAssurance, "isolated-config-digest-bound");
	assert.equal(typeof inspectData.auditWritten, "boolean");
	assert.equal(typeof inspectData.audit.count, "number");
	assert.ok(Array.isArray(inspectData.warnings));
	assert.equal(h.port.calls.length, 2);
	assert.deepEqual(h.port.calls[0].argv.slice(-3), ["sha256sum", "--", scriptPath]);
	const call = h.port.calls[1];
	assert.equal(call.binary, "ssh");
	assert.equal(call.argv[0], "-F");
	assert.equal(call.argv[1], h.configPath);
	assert.ok(call.argv.includes("BatchMode=yes"));
	assert.deepEqual(remoteTail(call.argv), ["bash", scriptPath, ...args]);
	assert.equal(call.cwd, realpathSync(h.project));
	assert.equal(call.stdin, undefined);
	assert.equal(h.state.confirms, confirmsBeforeInspect);
	assert.deepEqual(snapshot(h.cwd), beforeInspect);

	// Target identity change makes the ledger entry stale and rejects with zero port calls.
	const originalConfig = readFileSync(h.configFile, "utf8");
	h.rewriteConfig((config) => {
		config.connectors.ssh.targets = [{ alias: "lab", host: "changed.lab.example", user: "phys", port: 22 }];
	});
	const driftedSummary = envelope(await h.readConnectors());
	const driftedSsh = (driftedSummary.result as Row).connectors.ssh as Row;
	assert.equal(driftedSsh.readOnlyScripts.count, 0);
	assert.equal(driftedSsh.readOnlyScripts.staleCount, 1);
	assert.equal((driftedSsh.readOnlyScripts.entries[0] as Row).active, false);
	assert.match(String((driftedSsh.readOnlyScripts.entries[0] as Row).reason), /target config identity changed/);
	const callsBeforeDrift = h.port.calls.length;
	const targetDrift = envelope(
		await h.readConnectors({
			connector: "ssh",
			action: "readonly_script",
			alias: "lab",
			scriptPath,
			scriptSha256: shaHex2,
			args,
		}),
	);
	assert.equal(targetDrift.ok, false);
	assert.match(targetDrift.error?.code ?? "", /UNAUTHORIZED/);
	assert.equal(h.port.calls.length, callsBeforeDrift);
	writeFileSync(h.configFile, originalConfig);

	// A copied project with the same ledger file does not inherit registrations (bound to projectRoot).
	const project2 = join(h.cwd, "project2");
	mkdirSync(join(project2, "state", ".workflow", "connectors"), { recursive: true });
	copyFileSync(h.registryPath(), join(project2, ...SSH_READONLY_REGISTRY_RELATIVE_PATH.split("/")));
	const ledgerCopyPath = join(project2, ...SSH_READONLY_REGISTRY_RELATIVE_PATH.split("/"));
	writeFileSync(ledgerCopyPath, readFileSync(ledgerCopyPath), { mode: 0o600 });
	h.rewriteConfig((config) => {
		config.projectRoot = project2;
	});
	const copiedSummary = envelope(await h.readConnectors());
	const copiedSsh = (copiedSummary.result as Row).connectors.ssh as Row;
	assert.equal(copiedSsh.readOnlyScripts.count, 0);
	assert.equal(copiedSsh.readOnlyScripts.staleCount, 1);
	assert.match(String((copiedSsh.readOnlyScripts.entries[0] as Row).reason), /projectRoot mismatch/);
	const copied = envelope(
		await h.readConnectors({
			connector: "ssh",
			action: "readonly_script",
			alias: "lab",
			scriptPath,
			scriptSha256: shaHex2,
			args,
		}),
	);
	assert.equal(copied.ok, false);
	assert.match(copied.error?.code ?? "", /UNAUTHORIZED|CONFLICT/);
	assert.equal(h.port.calls.length, callsBeforeDrift);
	writeFileSync(h.configFile, originalConfig);

	// Revoke requires confirmation; denied/wrong selector writes nothing.
	h.state.action = "deny";
	const revokeDenied = envelope(
		await h.applyConnector({
			action: "revoke_readonly_script",
			alias: "lab",
			scriptPath,
			scriptSha256: shaHex2,
		}),
	);
	assert.equal(revokeDenied.ok, false);
	assert.equal(revokeDenied.error?.code, "USER_CANCELLED");
	const beforeBadRevoke = snapshot(h.cwd);
	const confirmsBeforeBadRevoke = h.state.confirms;
	const wrongRevoke = envelope(
		await h.applyConnector({ action: "revoke_readonly_script", registrationId: "sshrs-0000000000000000" }),
	);
	assert.equal(wrongRevoke.ok, false);
	assert.match(wrongRevoke.error?.code ?? "", /CONFLICT/);
	const wrongHashRevoke = envelope(
		await h.applyConnector({
			action: "revoke_readonly_script",
			alias: "lab",
			scriptPath,
			scriptSha256: shaHex,
		}),
	);
	assert.equal(wrongHashRevoke.ok, false);
	assert.match(wrongHashRevoke.error?.code ?? "", /CONFLICT/);
	assert.equal(h.state.confirms, confirmsBeforeBadRevoke);
	assert.deepEqual(snapshot(h.cwd), beforeBadRevoke);
	assert.equal(h.port.calls.length, callsBeforeDrift);

	h.state.action = "approve";
	const revoked = envelope(
		await h.applyConnector({
			action: "revoke_readonly_script",
			alias: "lab",
			scriptPath,
			scriptSha256: shaHex2,
		}),
	);
	assert.equal(revoked.ok, true, JSON.stringify(revoked).slice(0, 800));
	assert.equal(revoked.outcome, "committed");
	const revokedData = revoked.result as Row;
	assert.equal(revokedData.revoked, true);
	assert.equal(revokedData.registrationId, regData.registrationId);
	assert.equal(revokedData.remaining, 0);
	assert.equal(revokedData.persisted, true);
	assert.equal(revokedData.mockOnly, true);
	assert.equal(revokedData.noRemoteExecution, true);
	assert.ok(revokedData.backupRelativePath);
	const ledger3 = readRegistry(h);
	assert.equal(ledger3.registrations.length, 0);
	assert.equal(ledger3.audit.length, 3);
	assert.equal((ledger3.audit[2] as Row).action, "revoke");
	assert.equal(lstatSync(h.registryPath()).mode & 0o777, 0o600);
	assert.equal(h.port.calls.length, callsBeforeDrift);

	const afterRevoke = envelope(
		await h.readConnectors({
			connector: "ssh",
			action: "readonly_script",
			alias: "lab",
			scriptPath,
			scriptSha256: shaHex2,
			args,
		}),
	);
	assert.equal(afterRevoke.ok, false);
	assert.match(afterRevoke.error?.code ?? "", /UNAUTHORIZED/);
	assert.equal(h.port.calls.length, callsBeforeDrift);
	const summaryAfterRevoke = envelope(await h.readConnectors());
	assert.equal((summaryAfterRevoke.result as Row).connectors.ssh.readOnlyScripts.count, 0);
});

test("host SSH static config readOnlyScripts, hostConfigured identityAssurance warning, and registry precedence", async (t) => {
	const staticShaHex = "3".repeat(64);
	const staticSha = `sha256:${staticShaHex}`;
	const h = await openHost(t, {
		ssh: {
			hostConfigured: true,
			targets: [
				{
					alias: "lab",
					host: "mock.lab.example",
					user: "phys",
					port: 22,
					hostIdentity: "mock-host-identity-1",
					options: ["IdentitiesOnly=yes"],
				},
			],
			readOnlyScripts: [
				{
					alias: "lab",
					scriptPath: "~/static-check.sh",
					scriptSha256: staticShaHex,
					allowedArgs: [],
					description: "static readonly check",
				},
			],
		},
		handler: () => okRun(` ${staticShaHex}  script\n`),
	});
	const before = snapshot(h.cwd);
	const summary = envelope(await h.readConnectors());
	assert.equal(summary.ok, true, JSON.stringify(summary).slice(0, 800));
	const ssh = (summary.result as Row).connectors.ssh as Row;
	assert.equal(ssh.configEnabled, true);
	assert.equal(ssh.sshConfigMode, "host-configured");
	assert.equal(ssh.hostConfigured, true);
	assert.equal(ssh.identityAssurance, "host-configured-unverified");
	assert.ok((ssh.warnings as string[]).some((warning) => /hostConfigured/.test(warning)));
	assert.ok((ssh.warnings as string[]).some((warning) => /unverified/.test(warning)));
	assert.equal(ssh.readOnlyScripts.count, 1);
	assert.equal(ssh.readOnlyScripts.staticCount, 1);
	assert.equal(ssh.readOnlyScripts.registeredCount, 0);
	const staticEntry = ssh.readOnlyScripts.entries[0] as Row;
	assert.equal(staticEntry.source, "config");
	assert.equal(staticEntry.alias, "lab");
	assert.equal(staticEntry.host, "mock.lab.example");
	assert.equal(staticEntry.user, "phys");
	assert.equal(staticEntry.port, 22);
	assert.equal(staticEntry.scriptPath, "~/static-check.sh");
	assert.equal(staticEntry.scriptSha256, staticSha);
	assert.equal(staticEntry.active, true);
	assert.equal(h.port.calls.length, 0);
	assert.equal(h.state.confirms, 0);
	assert.deepEqual(snapshot(h.cwd), before);

	// hostConfigured mode uses explicit host/user/port with -F /dev/null; identity assurance is honest.
	const inspected = envelope(
		await h.readConnectors({
			connector: "ssh",
			action: "readonly_script",
			alias: "lab",
			scriptPath: "~/static-check.sh",
			scriptSha256: staticShaHex,
		}),
	);
	assert.equal(inspected.ok, true, JSON.stringify(inspected).slice(0, 800));
	const inspectedData = inspected.result as Row;
	assert.deepEqual(inspectedData.remoteArgv, ["bash", "~/static-check.sh"]);
	assert.equal(inspectedData.mockOnly, true);
	assert.equal(inspectedData.identityAssurance, "host-configured-unverified");
	assert.ok((inspectedData.warnings as string[]).some((warning) => /hostConfigured|unverified/.test(warning)));
	assert.equal(h.port.calls.length, 2);
	assert.deepEqual(h.port.calls[0].argv.slice(-3), ["sha256sum", "--", "~/static-check.sh"]);
	const call = h.port.calls[1];
	assert.equal(call.binary, "ssh");
	assert.equal(call.argv[0], "-F");
	assert.equal(call.argv[1], "/dev/null");
	assert.ok(call.argv.includes("phys@mock.lab.example"));
	assert.ok(call.argv.includes("-p"));
	assert.ok(call.argv.includes("22"));
	assert.deepEqual(remoteTail(call.argv), ["bash", "~/static-check.sh"]);
	assert.equal(h.state.confirms, 0);

	// Static entries accept only exact allowedArgs; wrong args reject with zero port call.
	const callsBeforeArgs = h.port.calls.length;
	const wrongArgs = envelope(
		await h.readConnectors({
			connector: "ssh",
			action: "readonly_script",
			alias: "lab",
			scriptPath: "~/static-check.sh",
			scriptSha256: staticShaHex,
			args: ["--extra"],
		}),
	);
	assert.equal(wrongArgs.ok, false);
	assert.match(wrongArgs.error?.code ?? "", /UNAUTHORIZED/);
	assert.equal(h.port.calls.length, callsBeforeArgs);

	// Host registry cannot override or revoke a static config entry (zero writes/confirm).
	const beforeStaticConflict = snapshot(h.cwd);
	const confirmsBeforeStaticConflict = h.state.confirms;
	const registerConflict = envelope(
		await h.applyConnector({
			action: "register_readonly_script",
			alias: "lab",
			scriptPath: "~/static-check.sh",
			scriptSha256: staticShaHex,
		}),
	);
	assert.equal(registerConflict.ok, false);
	assert.match(registerConflict.error?.code ?? "", /CONFLICT/);
	assert.match(registerConflict.error?.message ?? "", /statically in workflow\.json/);
	const revokeConflict = envelope(
		await h.applyConnector({
			action: "revoke_readonly_script",
			alias: "lab",
			scriptPath: "~/static-check.sh",
		}),
	);
	assert.equal(revokeConflict.ok, false);
	assert.match(revokeConflict.error?.code ?? "", /CONFLICT/);
	assert.match(revokeConflict.error?.message ?? "", /statically in workflow\.json/);
	assert.equal(h.state.confirms, confirmsBeforeStaticConflict);
	assert.equal(h.port.calls.length, callsBeforeArgs);
	assert.deepEqual(snapshot(h.cwd), beforeStaticConflict);

	// A distinct host-registered script coexists with the static entry and is visible in summary.
	const registered = envelope(
		await h.applyConnector({
			action: "register_readonly_script",
			alias: "lab",
			scriptPath: "~/extra-check.sh",
			scriptSha256: staticShaHex,
			allowedArgs: [],
		}),
	);
	assert.equal(registered.ok, true, JSON.stringify(registered).slice(0, 800));
	const summaryBoth = envelope(await h.readConnectors());
	const bothSsh = (summaryBoth.result as Row).connectors.ssh as Row;
	assert.equal(bothSsh.readOnlyScripts.staticCount, 1);
	assert.equal(bothSsh.readOnlyScripts.registeredCount, 1);
	assert.equal(bothSsh.readOnlyScripts.count, 2);
	assert.equal(bothSsh.readOnlyScripts.staleCount, 0);
});

test("SSH config schema validates readOnlyScripts/target hostIdentity/options and rejects unsafe/unknown fields", () => {
	const base = {
		schemaVersion: 3,
		projectRoot: "/tmp/synthetic-project",
		connectors: {
			ssh: {
				enabled: true,
				isolatedConfigPath: "/tmp/synthetic-ssh-config",
				targets: [
					{
						alias: "lab",
						host: "mock.lab.example",
						user: "phys",
						port: 22,
						hostIdentity: "mock-host-identity-1",
						options: ["IdentitiesOnly=yes", "BatchMode=yes"],
					},
				],
				readOnlyScripts: [
					{
						alias: "lab",
						scriptPath: "~/bin/check.sh",
						scriptSha256: "a".repeat(64),
						allowedArgs: ["--brief"],
						description: "synthetic readonly script",
					},
				],
			},
		},
	};
	const accepted = validateWorkflowConfig(base);
	assert.equal(accepted.ok, true, accepted.ok ? "" : accepted.message);
	if (accepted.ok) {
		const ssh = (accepted.config.connectors?.ssh ?? {}) as Row;
		const target = (ssh.targets as Row[])[0] as Row;
		assert.equal(target.hostIdentity, "mock-host-identity-1");
		assert.deepEqual(target.options, ["IdentitiesOnly=yes", "BatchMode=yes"]);
		const script = (ssh.readOnlyScripts as Row[])[0] as Row;
		assert.equal(script.projectRoot, "/tmp/synthetic-project");
		assert.equal(script.scriptSha256, `sha256:${"a".repeat(64)}`);
		assert.equal(script.scriptPath, "~/bin/check.sh");
		assert.deepEqual(script.allowedArgs, ["--brief"]);
	}
	function mutate(edit: (ssh: Row, config: Row) => void): ReturnType<typeof validateWorkflowConfig> {
		const clone = JSON.parse(JSON.stringify(base)) as Row;
		edit(clone.connectors.ssh as Row, clone);
		return validateWorkflowConfig(clone);
	}
	const script0 = (ssh: Row): Row => (ssh.readOnlyScripts as Row[])[0] as Row;
	const target0 = (ssh: Row): Row => (ssh.targets as Row[])[0] as Row;
	const rejectedCases: readonly [string, ReturnType<typeof validateWorkflowConfig>][] = [
		[
			"bad script hash",
			mutate((ssh) => {
				script0(ssh).scriptSha256 = "zz";
			}),
		],
		[
			"short script hash",
			mutate((ssh) => {
				script0(ssh).scriptSha256 = "abcd";
			}),
		],
		[
			"sensitive script path",
			mutate((ssh) => {
				script0(ssh).scriptPath = "~/.ssh/id_rsa";
			}),
		],
		[
			"absolute script path",
			mutate((ssh) => {
				script0(ssh).scriptPath = "/bin/check.sh";
			}),
		],
		[
			"traversal script path",
			mutate((ssh) => {
				script0(ssh).scriptPath = "~/../escape.sh";
			}),
		],
		[
			"shell meta arg",
			mutate((ssh) => {
				script0(ssh).allowedArgs = ["--brief;id"];
			}),
		],
		[
			"unknown readonly field",
			mutate((ssh) => {
				script0(ssh).extra = true;
			}),
		],
		[
			"unknown target field",
			mutate((ssh) => {
				target0(ssh).bogus = true;
			}),
		],
		[
			"bad hostIdentity",
			mutate((ssh) => {
				target0(ssh).hostIdentity = "has space";
			}),
		],
		[
			"bad target option",
			mutate((ssh) => {
				target0(ssh).options = ["Bad Option"];
			}),
		],
		[
			"too many target options",
			mutate((ssh) => {
				target0(ssh).options = Array.from({ length: 17 }, (_, i) => `Opt${i}=yes`);
			}),
		],
		[
			"relative projectRoot",
			mutate((ssh) => {
				script0(ssh).projectRoot = "relative/project";
			}),
		],
		[
			"non-array readOnlyScripts",
			mutate((ssh) => {
				ssh.readOnlyScripts = "nope";
			}),
		],
		[
			"missing projectRoot",
			mutate((ssh, config) => {
				delete config.projectRoot;
				delete script0(ssh).projectRoot;
			}),
		],
		[
			"secret field",
			mutate((ssh) => {
				target0(ssh).password = "not-allowed";
			}),
		],
	];
	for (const [label, result] of rejectedCases) {
		assert.equal(result.ok, false, `${label} should be rejected`);
		if (!result.ok) assert.match(result.message, /ssh|script|hash|path|option|field|safe|projectRoot|secret/i, label);
	}
});

test("host SSH approval key file validation fails closed on unsafe or missing agentDir key files", async (t) => {
	const h = await openHost(t);
	const keyPath = h.keyPath();
	assert.equal(existsSync(keyPath), false);
	// Wrong length (mode 0600) fails closed with zero port call.
	writeFileSync(keyPath, Buffer.alloc(16, 1), { mode: 0o600 });
	const shortKey = envelope(await h.readConnectors({ connector: "ssh", action: "status" }));
	assert.equal(shortKey.ok, false);
	assert.match(shortKey.error?.code ?? "", /IO_FAILED|PATH_DENIED|INVALID_INPUT/);
	assert.match(shortKey.error?.message ?? "", /approval key/i);
	assert.equal(h.port.calls.length, 0);
	// Loose permissions fail closed.
	unlinkSync(keyPath);
	writeFileSync(keyPath, Buffer.alloc(32, 2));
	chmodSync(keyPath, 0o644); // A restrictive umask would otherwise make this fixture private.
	const looseKey = envelope(await h.readConnectors({ connector: "ssh", action: "status" }));
	assert.equal(looseKey.ok, false);
	assert.match(looseKey.error?.code ?? "", /PATH_DENIED/);
	assert.match(looseKey.error?.message ?? "", /0600/);
	assert.equal(h.port.calls.length, 0);
	// Symlink key file fails closed.
	unlinkSync(keyPath);
	const other = join(h.root, "other-key");
	writeFileSync(other, Buffer.alloc(32, 3), { mode: 0o600 });
	symlinkSync(other, keyPath);
	const symlinkKey = envelope(await h.readConnectors({ connector: "ssh", action: "status" }));
	assert.equal(symlinkKey.ok, false);
	assert.match(symlinkKey.error?.code ?? "", /PATH_DENIED/);
	assert.match(symlinkKey.error?.message ?? "", /regular|symlink|0600/i);
	assert.equal(h.port.calls.length, 0);
});
