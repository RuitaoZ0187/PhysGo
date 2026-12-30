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
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ToolResult } from "@physgo/contracts";
import { OVERLEAF_BINDING_RELATIVE_PATH } from "../../features/workflow/src/engine/connectors/overleaf.ts";
import type {
	OverleafRemoteFile,
	OverleafRemoteSnapshot,
	OverleafTransportPort,
} from "../../features/workflow/src/engine/contracts/connectors.ts";
import type { WorkflowResult } from "../../features/workflow/src/engine/contracts/ports.ts";
import { withReadRoots } from "../../features/workflow/src/engine/files.ts";
import { failResult, okRead } from "../../features/workflow/src/engine/result.ts";
import { loadWorkflowConfig } from "../../features/workflow/src/host/config.ts";
import {
	computeOverleafPushScopeDigest,
	OVERLEAF_GRANT_INVALIDATION_CUSTOM_TYPE,
	OVERLEAF_PUSH_GRANT_CUSTOM_TYPE,
	prepareConnectorApply,
	readOverleafGrantState,
	summarizeOverleafGrants,
} from "../../features/workflow/src/host/ops/connector.ts";
import type { PreparedHostApply } from "../../features/workflow/src/host/ops/types.ts";
import { canSkipWorkflowApplyConfirmation } from "../../features/workflow/src/host/tools.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHost, type RuntimeHostOptions } from "../src/host.ts";
import { configureOverleaf } from "../src/overleaf-settings.ts";

const READ = "workflow_read";
const APPLY = "workflow_apply";
const PROJECT = "abcdefabcdefabcdefabcde4";
const SECRET_VALUE_PATTERN = /cookie|token|password|passwd|secret|private_key|session/i;
const CREDENTIAL_PATTERN = /cookie|token|password|passwd|secret|private_key/i;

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

function sha(data: Buffer | string): string {
	return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

function encodeBytes(bytes: Buffer): { readonly encoding: "utf8" | "base64"; readonly content: string } {
	if (bytes.includes(0)) return { encoding: "base64", content: bytes.toString("base64") };
	const text = bytes.toString("utf8");
	if (!Buffer.from(text, "utf8").equals(bytes)) return { encoding: "base64", content: bytes.toString("base64") };
	return { encoding: "utf8", content: text };
}

function snapshot(root: string) {
	const entries = readdirSync(root, { recursive: true, withFileTypes: true });
	const paths = [root, ...entries.map((entry) => join(entry.parentPath, entry.name))];
	return paths.sort().map((path) => {
		const stat = lstatSync(path, { bigint: true });
		assert.ok(stat.isDirectory() || stat.isFile(), path);
		return [relative(root, path), stat.mode, stat.mtimeNs, stat.isFile() ? sha(readFileSync(path)) : null];
	});
}

function envelope(result: ToolResult): Envelope {
	const value = result.details as Envelope | undefined;
	assert.ok(value, JSON.stringify(result).slice(0, 800));
	assert.equal(result.isError === true, !value.ok, JSON.stringify(result).slice(0, 800));
	return value;
}

class MockOverleafPort implements OverleafTransportPort {
	readonly accountScope = "fixture-account";
	readonly kind = "overleaf" as const;

	disabled = false;
	supportsPush = true;

	readonly projects = new Map<string, { readonly files: Map<string, { readonly bytes: Buffer }>; revision: number }>();

	pushCalls = 0;

	fetchCalls = 0;

	lastPush: {
		readonly projectId: string;
		readonly baseRevision: string;
		readonly files: readonly OverleafRemoteFile[];
	} | null = null;

	constructor(projectId: string) {
		this.projects.set(projectId, { files: new Map(), revision: 0 });
	}

	private project(projectId: string) {
		let project = this.projects.get(projectId);
		if (!project) {
			project = { files: new Map(), revision: 0 };
			this.projects.set(projectId, project);
		}
		return project;
	}

	setRemote(projectId: string, path: string, bytes: Buffer | string): void {
		const project = this.project(projectId);
		project.files.set(path, { bytes: Buffer.from(bytes) });
		project.revision += 1;
	}

	remoteBytes(projectId: string, path: string): Buffer | undefined {
		return this.project(projectId).files.get(path)?.bytes;
	}

	remoteRevision(projectId: string): string {
		return `rev-${this.project(projectId).revision}`;
	}

	async fetchSnapshot(input: { readonly projectId: string }): Promise<WorkflowResult<OverleafRemoteSnapshot>> {
		this.fetchCalls += 1;
		const project = this.project(input.projectId);
		const files: OverleafRemoteFile[] = [...project.files.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([path, stored]) => {
				const encoded = encodeBytes(stored.bytes);
				return { path, content: encoded.content, sha256: sha(stored.bytes), encoding: encoded.encoding };
			});
		return okRead({ projectId: input.projectId, revision: `rev-${project.revision}`, files });
	}

	async pushFiles(input: {
		readonly projectId: string;
		readonly baseRevision: string;
		readonly files: readonly OverleafRemoteFile[];
	}): Promise<
		WorkflowResult<{
			readonly revision: string;
			readonly requestId: string;
			readonly files: readonly OverleafRemoteFile[];
		}>
	> {
		this.pushCalls += 1;
		this.lastPush = input;
		const project = this.project(input.projectId);
		if (input.baseRevision !== `rev-${project.revision}`) {
			return failResult({
				code: "CONFLICT",
				message: `baseRevision mismatch: expected rev-${project.revision}, got ${input.baseRevision}`,
			});
		}
		for (const file of input.files) {
			const bytes =
				file.encoding === "base64" ? Buffer.from(file.content, "base64") : Buffer.from(file.content, "utf8");
			assert.equal(sha(bytes), file.sha256);
			project.files.set(file.path, { bytes });
		}
		project.revision += 1;
		return okRead({
			revision: `rev-${project.revision}`,
			requestId: `req-${this.pushCalls}`,
			files: input.files,
		});
	}
}

interface OverleafFixture {
	readonly root: string;
	readonly cwd: string;
	readonly project: string;
	readonly manuscript: string;
	readonly agentDir: string;
	readonly homeDir: string;
	readonly tmpDir: string;
	readonly configFile: string;
	readonly hosts: RuntimeHost[];
}

interface FixtureOptions {
	readonly files?: Readonly<Record<string, string | Buffer>>;
	readonly overleaf?: false | { readonly enabled?: boolean; readonly projectId?: string; readonly label?: string };
}

function buildFixture(t: TestContext, options: FixtureOptions = {}): OverleafFixture {
	const root = mkdtempSync(join(tmpdir(), "stage3-overleaf-wiring-"));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const project = join(cwd, "project");
	const manuscript = join(project, "project");
	const work = join(cwd, "work");
	for (const directory of [cwd, project, manuscript, work, agentDir, homeDir, tmpDir]) {
		mkdirSync(directory, { recursive: true });
	}
	seedProject(project);
	const files: Readonly<Record<string, string | Buffer>> = options.files ?? { "main.tex": "base\n" };
	for (const [relativePath, content] of Object.entries(files)) {
		const target = join(manuscript, ...relativePath.split("/"));
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	}
	const overleaf =
		options.overleaf === false ? undefined : (options.overleaf ?? { enabled: true, projectId: PROJECT });
	const configFile = join(agentDir, "workflow.json");
	writeFileSync(
		configFile,
		JSON.stringify({
			schemaVersion: 3,
			projectRoot: project,
			...(overleaf === undefined
				? {}
				: {
						connectors: {
							overleaf: {
								enabled: overleaf.enabled ?? true,
								...(overleaf.projectId !== undefined
									? { projectId: overleaf.projectId }
									: { projectId: PROJECT }),
								...(overleaf.label !== undefined ? { label: overleaf.label } : {}),
							},
						},
					}),
		}),
	);
	const hosts: RuntimeHost[] = [];
	t.after(async () => {
		for (const host of hosts.splice(0)) {
			try {
				await host.dispose();
			} catch {
				// synthetic fixture: dispose best effort only during cleanup
			}
		}
		rmSync(root, { recursive: true, force: true });
	});
	return { root, cwd, project, manuscript, agentDir, homeDir, tmpDir, configFile, hosts };
}

interface HostState {
	approvals: number;
	confirms: number;
	action: "approve" | "deny";
	onDecision: ((request: { readonly requestId: string; readonly body?: string }) => void) | null;
	readonly confirmBodies: string[];
}

interface HostHandle {
	readonly host: RuntimeHost;
	readonly port: MockOverleafPort | null;
	readonly state: HostState;
	readConnectors(payload?: Payload): Promise<ToolResult>;
	applyConnector(payload: Payload): Promise<ToolResult>;
	bindingPath(): string;
	bindingJson(): Row;
	readManuscript(relativePath: string): Buffer;
	writeManuscript(relativePath: string, content: string | Buffer): void;
}

interface AttachOptions {
	readonly port?: MockOverleafPort | null;
	readonly sessionManager?: SessionManager;
}

async function attachHost(_t: TestContext, fixture: OverleafFixture, options: AttachOptions = {}): Promise<HostHandle> {
	const port = options.port === undefined ? null : options.port;
	const state: HostState = {
		approvals: 0,
		confirms: 0,
		action: "approve",
		onDecision: null,
		confirmBodies: [],
	};
	const hostOptions: RuntimeHostOptions = {
		cwd: fixture.cwd,
		agentDir: fixture.agentDir,
		homeDir: fixture.homeDir,
		tmpDir: fixture.tmpDir,
		env: {
			HOME: fixture.homeDir,
			TMPDIR: fixture.tmpDir,
			PI_CODING_AGENT_DIR: fixture.agentDir,
			PATH: "/usr/bin:/bin",
		},
		workflow: "local",
		workflowWriteRoot: join(fixture.cwd, "work"),
		...(port !== null ? { workflowConnectorPorts: { overleaf: port } } : {}),
		session: {
			tools: [READ, APPLY],
			...(options.sessionManager ? { sessionManager: options.sessionManager } : {}),
		},
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "synthetic overleaf host fixture" }),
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
				state.onDecision?.(request);
				return {
					requestId: request.requestId,
					action: state.action,
					...(request.sessionChoice ? { scope: "session" as const } : {}),
				};
			},
		},
	};
	const host = await createRuntimeHost(hostOptions);
	fixture.hosts.push(host);
	return {
		host,
		port,
		state,
		readConnectors(payload: Payload = {}) {
			return host.runtime.executeTool(READ, {
				op: "inspect",
				payload: { target: "connectors", ...payload },
			});
		},
		applyConnector(payload: Payload) {
			return host.runtime.executeTool(APPLY, { op: "connector", payload: { connector: "overleaf", ...payload } });
		},
		bindingPath() {
			return join(fixture.project, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"));
		},
		bindingJson() {
			return JSON.parse(
				readFileSync(join(fixture.project, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/")), "utf8"),
			) as Row;
		},
		readManuscript(relativePath: string) {
			return readFileSync(join(fixture.manuscript, ...relativePath.split("/")));
		},
		writeManuscript(relativePath: string, content: string | Buffer) {
			const target = join(fixture.manuscript, ...relativePath.split("/"));
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, content);
		},
	};
}

async function verifyMatchingFiles(h: HostHandle) {
	assert.deepEqual(h.bindingJson().baseline, { files: {} });
	const before = h.state.confirms;
	const pull = envelope(await h.applyConnector({ action: "pull" }));
	assert.equal(pull.ok, true, JSON.stringify(pull).slice(0, 800));
	assert.equal(pull.outcome, "committed");
	assert.equal(h.state.confirms, before + 1);
	assert.equal(h.bindingJson().baseline.revision, h.port?.remoteRevision(PROJECT));
}

async function disposeHandle(fixture: OverleafFixture, handle: HostHandle): Promise<void> {
	const index = fixture.hosts.indexOf(handle.host);
	if (index >= 0) fixture.hosts.splice(index, 1);
	await handle.host.dispose();
}

function grantEntries(host: RuntimeHost, customType = OVERLEAF_PUSH_GRANT_CUSTOM_TYPE): Row[] {
	return host.runtime.session
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === customType) as Row[];
}

test("host Overleaf lifecycle: inspect status/diff, bind, push with session grant skip, remote/scope changes, revoke, rebind/unbind invalidation", async (t) => {
	const port = new MockOverleafPort(PROJECT);
	const fixture = buildFixture(t, { files: { "main.tex": "v1\n" } });
	const h = await attachHost(t, fixture, { port });
	assert.ok(h.port);

	// 1. inspect status before bind: local-only, no remote fetch, no writes.
	let before = snapshot(fixture.cwd);
	const statusBeforeBind = envelope(await h.readConnectors({ connector: "overleaf", action: "status" }));
	assert.equal(statusBeforeBind.ok, true, JSON.stringify(statusBeforeBind).slice(0, 800));
	assert.equal(statusBeforeBind.outcome, "read_only");
	const statusData = statusBeforeBind.result as Row;
	assert.equal(statusData.connector, "overleaf");
	assert.equal(statusData.action, "status");
	assert.equal(statusData.readOnly, true);
	assert.equal(statusData.exists, false);
	assert.equal(statusData.bound, false);
	assert.equal(statusData.enabled, false);
	assert.equal(statusData.portAvailable, true);
	assert.equal(statusData.capabilities.diff, false);
	assert.equal(statusData.remote.available, false);
	assert.equal(statusData.remote.status, "unavailable");
	assert.deepEqual(statusData.grants.activeGrants, []);
	assert.equal(port.fetchCalls, 0);
	assert.equal(port.pushCalls, 0);
	assert.equal(h.state.confirms, 0);
	assert.deepEqual(snapshot(fixture.cwd), before);

	// inspect diff before bind: readable unavailable, no fetch/push/writes.
	const diffUnbound = envelope(await h.readConnectors({ connector: "overleaf", action: "diff" }));
	assert.equal(diffUnbound.ok, true, JSON.stringify(diffUnbound).slice(0, 800));
	assert.equal(diffUnbound.outcome, "read_only");
	const diffUnboundData = diffUnbound.result as Row;
	assert.equal(diffUnboundData.available, false);
	assert.equal(diffUnboundData.status, "unavailable");
	assert.equal(diffUnboundData.pushFilesCalled, false);
	assert.equal(port.pushCalls, 0);
	assert.equal(port.fetchCalls, 0);
	assert.equal(h.state.confirms, 0);
	assert.deepEqual(snapshot(fixture.cwd), before);

	// 2. bind writes only local binding metadata; no credentials.
	const bind = envelope(await h.applyConnector({ action: "bind", projectId: PROJECT }));
	assert.equal(bind.ok, true, JSON.stringify(bind).slice(0, 800));
	assert.equal(bind.outcome, "committed");
	assert.equal(h.state.confirms, 1);
	assert.equal(existsSync(h.bindingPath()), true);
	const bindingRaw = readFileSync(h.bindingPath(), "utf8");
	assert.equal(SECRET_VALUE_PATTERN.test(bindingRaw), false);
	const binding = JSON.parse(bindingRaw) as Row;
	assert.equal(binding.projectId, PROJECT);
	assert.equal(binding.localRoot, "project");
	assert.equal(port.fetchCalls, 0);
	assert.deepEqual(binding.baseline, { files: {} });
	assert.equal((bind.result as Row).localOnly, true);
	assert.equal((bind.result as Row).remoteStatus, "not_checked");
	const bindConfirm = h.state.confirmBodies.at(-1) ?? "";
	assert.match(bindConfirm, /Overleaf bind preview/);
	assert.ok(bindConfirm.includes(`Project: ${PROJECT}`));
	assert.match(bindConfirm, /localRoot: project/);
	assert.equal(CREDENTIAL_PATTERN.test(bindConfirm), false);
	const fetchAfterBind = port.fetchCalls;
	const statusAfterBind = envelope(await h.readConnectors({ connector: "overleaf", action: "status" }));
	assert.equal(statusAfterBind.ok, true);
	const statusAfterBindData = statusAfterBind.result as Row;
	assert.equal(statusAfterBindData.exists, true);
	assert.equal(statusAfterBindData.bound, true);
	assert.equal(statusAfterBindData.projectId, PROJECT);
	assert.equal(statusAfterBindData.enabled, true);
	assert.equal(statusAfterBindData.capabilities.diff, true);
	assert.equal(statusAfterBindData.remote.available, false);
	assert.equal(statusAfterBindData.remote.status, "not_checked");
	assert.equal(statusAfterBindData.remoteVerified, false);
	assert.deepEqual(statusAfterBindData.grants.activeGrants, []);
	assert.equal(port.fetchCalls, fetchAfterBind, "status must not fetch remote");

	// 3. inspect diff is read-only: fetches snapshot, computes diff, never pushFiles.
	h.writeManuscript("main.tex", "v2\n");
	before = snapshot(fixture.cwd);
	const confirmsBeforeDiff = h.state.confirms;
	port.supportsPush = false;
	const diffRead = envelope(await h.readConnectors({ connector: "overleaf", action: "diff" }));
	assert.equal(diffRead.ok, true, JSON.stringify(diffRead).slice(0, 800));
	assert.equal(diffRead.outcome, "read_only");
	const diffData = diffRead.result as Row;
	assert.equal(diffData.available, true);
	assert.equal(diffData.status, "available");
	assert.equal(diffData.remoteStatus, "verified");
	assert.equal(diffData.pushFilesCalled, false);
	assert.ok(port.fetchCalls > fetchAfterBind);
	assert.equal(port.pushCalls, 0);
	assert.deepEqual(diffData.targetFiles, ["main.tex"]);
	assert.ok(
		(diffData.diff.entries as Row[]).some(
			(entry) => entry.path === "main.tex" && (entry.state === "local_changed" || entry.state === "local_only"),
		),
	);
	const fetchesBeforePush = port.fetchCalls;
	const unsupported = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(unsupported.ok, false);
	assert.equal(unsupported.error?.code, "DISABLED");
	assert.equal(unsupported.error?.details?.reason, "unsupported");
	assert.equal(port.fetchCalls, fetchesBeforePush);
	assert.equal(port.pushCalls, 0);
	assert.equal(h.state.confirms, confirmsBeforeDiff);
	assert.deepEqual(snapshot(fixture.cwd), before);
	port.supportsPush = true;

	// 4. first push requires confirmation, pushes once, backs up, readback + baseline + grant entry.
	const push1 = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(push1.ok, true, JSON.stringify(push1).slice(0, 800));
	assert.equal(push1.outcome, "committed");
	assert.equal(h.state.confirms, 2);
	assert.equal(port.pushCalls, 1);
	const push1Data = push1.result as Row;
	assert.deepEqual(push1Data.targetFiles, ["main.tex"]);
	assert.equal(push1Data.readback.verified, true);
	assert.equal(push1Data.push.revision, "rev-1");
	assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "v2\n");
	assert.match(String(push1Data.backup.relativePath), /^project\/backup\/overleaf-/);
	assert.equal(existsSync(join(fixture.project, push1Data.backup.relativePath)), true);
	assert.equal(h.bindingJson().baseline.files["main.tex"], sha("v2\n"));
	const grantsAfterPush1 = grantEntries(h.host);
	assert.equal(grantsAfterPush1.length, 1);
	const grant1 = grantsAfterPush1[0]!.data as Row;
	assert.equal(grant1.schemaVersion, "pg-overleaf-push-grant-1");
	assert.equal(grant1.projectId, PROJECT);
	assert.equal(grant1.localRoot, "project");
	assert.equal(grant1.bindingFileHash, push1Data.bindingFileHash);
	assert.equal(grant1.remoteRevision, "rev-1");
	assert.equal(grant1.scopeDigest, computeOverleafPushScopeDigest(PROJECT, "project", "rev-1", ["main.tex"]));
	assert.equal(grant1.previewDigest, push1Data.previewDigest);
	assert.equal(typeof grant1.grantedAt, "string");
	const statusWithGrant = envelope(await h.readConnectors({ connector: "overleaf", action: "status" }));
	assert.equal(statusWithGrant.ok, true);
	const statusWithGrantData = statusWithGrant.result as Row;
	assert.equal(statusWithGrantData.grants.activeGrants.length, 1);
	assert.equal(statusWithGrantData.grants.activeGrants[0].scopeDigest, grant1.scopeDigest);
	assert.equal(statusWithGrantData.grants.activeGrants[0].remoteRevision, "rev-1");
	assert.equal(SECRET_VALUE_PATTERN.test(JSON.stringify(statusWithGrantData.grants)), false);

	// 5. second push same scope / same remote revision / no conflict skips repeated confirm.
	h.writeManuscript("main.tex", "v3\n");
	const confirmsBeforePush2 = h.state.confirms;
	const push2 = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(push2.ok, true, JSON.stringify(push2).slice(0, 800));
	assert.equal(push2.outcome, "committed");
	assert.equal(h.state.confirms, confirmsBeforePush2, "same-scope push must reuse the session grant");
	assert.equal(port.pushCalls, 2);
	const push2Data = push2.result as Row;
	assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "v3\n");
	assert.equal(h.bindingJson().baseline.files["main.tex"], sha("v3\n"));
	const grantsAfterPush2 = grantEntries(h.host);
	assert.equal(grantsAfterPush2.length, 2);
	const grant2 = grantsAfterPush2[1]!.data as Row;
	assert.equal(grant2.bindingFileHash, push2Data.bindingFileHash);
	assert.equal(grant2.remoteRevision, "rev-2");
	assert.equal(h.bindingJson().baseline.revision, "rev-2");

	// 6. revoke clears session grant without touching binding/files; next push confirms.
	const beforeRevoke = snapshot(fixture.cwd);
	const confirmsBeforeRevoke = h.state.confirms;
	const revoke = envelope(await h.applyConnector({ action: "revoke" }));
	assert.equal(revoke.ok, true, JSON.stringify(revoke).slice(0, 800));
	assert.equal(revoke.outcome, "committed");
	assert.equal(h.state.confirms, confirmsBeforeRevoke + 1);
	const revokeData = revoke.result as Row;
	assert.equal(revokeData.revoked, true);
	assert.equal(revokeData.hadActiveGrant, true);
	assert.equal(revokeData.persisted, true);
	assert.ok(revokeData.scopeDigest);
	assert.deepEqual(snapshot(fixture.cwd), beforeRevoke);
	const sessionId = h.host.runtime.session.id;
	const branchAfterRevoke = readOverleafGrantState(h.host.runtime.session.getBranch(), sessionId);
	assert.equal(branchAfterRevoke.activeGrant, null);
	assert.equal(branchAfterRevoke.latestRevocation?.reason, "revoke");
	const statusAfterRevoke = envelope(await h.readConnectors({ connector: "overleaf", action: "status" }));
	const statusAfterRevokeData = statusAfterRevoke.result as Row;
	assert.deepEqual(statusAfterRevokeData.grants.activeGrants, []);
	assert.equal(statusAfterRevokeData.grants.revoked, true);
	assert.equal(statusAfterRevokeData.grants.latestRevocation.reason, "revoke");

	h.writeManuscript("main.tex", "v4\n");
	const confirmsBeforePushAfterRevoke = h.state.confirms;
	const pushAfterRevoke = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(pushAfterRevoke.ok, true, JSON.stringify(pushAfterRevoke).slice(0, 800));
	assert.equal(pushAfterRevoke.outcome, "committed");
	assert.equal(h.state.confirms, confirmsBeforePushAfterRevoke + 1, "revoked grant must require confirm again");
	assert.equal(port.pushCalls, 3);
	assert.equal(port.remoteRevision(PROJECT), "rev-3");
	assert.equal(
		readOverleafGrantState(h.host.runtime.session.getBranch(), sessionId).activeGrant?.remoteRevision,
		"rev-3",
	);

	// 7. remote revision change (unrelated remote addition) invalidates grant scope → confirm required.
	port.setRemote(PROJECT, "refs.bib", "remote refs\n");
	h.writeManuscript("main.tex", "v5\n");
	const confirmsBeforeRemoteDrift = h.state.confirms;
	const pushRemoteDrift = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(pushRemoteDrift.ok, true, JSON.stringify(pushRemoteDrift).slice(0, 800));
	assert.equal(pushRemoteDrift.outcome, "committed");
	assert.equal(h.state.confirms, confirmsBeforeRemoteDrift + 1, "remote revision drift requires confirmation");
	assert.equal(port.pushCalls, 4);
	assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "v5\n");
	assert.equal(port.remoteBytes(PROJECT, "refs.bib")?.toString("utf8"), "remote refs\n");
	assert.equal(port.remoteRevision(PROJECT), "rev-5");

	// 8. new local file changes local file scope → confirmation required.
	h.writeManuscript("sections/extra.tex", "extra\n");
	h.writeManuscript("main.tex", "v6\n");
	const confirmsBeforeScopeChange = h.state.confirms;
	const pushScopeChange = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(pushScopeChange.ok, true, JSON.stringify(pushScopeChange).slice(0, 800));
	assert.equal(pushScopeChange.outcome, "committed");
	assert.equal(h.state.confirms, confirmsBeforeScopeChange + 1, "new local file scope requires confirmation");
	assert.equal(port.pushCalls, 5);
	const pushScopeData = pushScopeChange.result as Row;
	assert.deepEqual([...pushScopeData.targetFiles].sort(), ["main.tex", "sections/extra.tex"]);
	const grantScope = readOverleafGrantState(h.host.runtime.session.getBranch(), sessionId).activeGrant;
	assert.ok(grantScope);
	assert.equal(
		grantScope.scopeDigest,
		computeOverleafPushScopeDigest(PROJECT, "project", port.remoteRevision(PROJECT), [
			"main.tex",
			"sections/extra.tex",
		]),
	);

	// 9. collaborator conflict: both sides changed → prepare CONFLICT, zero confirm/push/writes.
	port.setRemote(PROJECT, "main.tex", "collaborator\n");
	h.writeManuscript("main.tex", "our-edit\n");
	const beforeConflict = snapshot(fixture.cwd);
	const confirmsBeforeConflict = h.state.confirms;
	const pushCallsBeforeConflict = port.pushCalls;
	const inspectConflict = envelope(await h.readConnectors({ connector: "overleaf", action: "diff" }));
	assert.equal(inspectConflict.ok, true);
	assert.equal(inspectConflict.outcome, "read_only");
	const entries = (inspectConflict.result as Row).diff.entries as Row[];
	assert.equal(entries.find((entry) => entry.path === "main.tex")?.state, "both_changed_conflict");
	const conflict = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(conflict.ok, false, JSON.stringify(conflict).slice(0, 800));
	assert.equal(conflict.error?.code, "CONFLICT");
	assert.equal(h.state.confirms, confirmsBeforeConflict);
	assert.equal(port.pushCalls, pushCallsBeforeConflict);
	assert.deepEqual(snapshot(fixture.cwd), beforeConflict);

	// Recover to a shared state, then establish a fresh active grant for invalidation tests.
	port.setRemote(PROJECT, "main.tex", "v6\n");
	h.writeManuscript("main.tex", "v7\n");
	const confirmsBeforeRecover = h.state.confirms;
	const recoverPush = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(recoverPush.ok, true, JSON.stringify(recoverPush).slice(0, 800));
	assert.equal(h.state.confirms, confirmsBeforeRecover + 1);
	assert.ok(readOverleafGrantState(h.host.runtime.session.getBranch(), sessionId).activeGrant);

	// 10. rebind to a different target localRoot invalidates old grant via engine hook; next push requires confirm.
	const manuscript2 = join(fixture.project, "manuscript");
	mkdirSync(join(manuscript2, "sections"), { recursive: true });
	writeFileSync(join(manuscript2, "main.tex"), "v7\n");
	writeFileSync(join(manuscript2, "sections", "extra.tex"), "extra\n");
	const confirmsBeforeRebind = h.state.confirms;
	const rebind = envelope(
		await h.applyConnector({ action: "bind", projectId: PROJECT, rebind: true, localRoot: "manuscript" }),
	);
	assert.equal(rebind.ok, true, JSON.stringify(rebind).slice(0, 800));
	assert.equal(rebind.outcome, "committed");
	assert.equal(h.state.confirms, confirmsBeforeRebind + 1);
	const rebindData = rebind.result as Row;
	assert.equal(rebindData.changed, true);
	assert.equal(rebindData.grantInvalidated, true);
	assert.equal(h.bindingJson().localRoot, "manuscript");
	const stateAfterRebind = readOverleafGrantState(h.host.runtime.session.getBranch(), sessionId);
	assert.equal(stateAfterRebind.activeGrant, null);
	assert.equal(stateAfterRebind.latestRevocation?.reason, "rebind");
	assert.ok(grantEntries(h.host, OVERLEAF_GRANT_INVALIDATION_CUSTOM_TYPE).length > 0);
	await verifyMatchingFiles(h);
	writeFileSync(join(manuscript2, "main.tex"), "v8\n");
	const confirmsBeforePushAfterRebind = h.state.confirms;
	const pushAfterRebind = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(pushAfterRebind.ok, true, JSON.stringify(pushAfterRebind).slice(0, 800));
	assert.equal(h.state.confirms, confirmsBeforePushAfterRebind + 1, "rebind must invalidate the grant");
	const grantAfterRebindPush = readOverleafGrantState(h.host.runtime.session.getBranch(), sessionId).activeGrant;
	assert.ok(grantAfterRebindPush);
	assert.equal(grantAfterRebindPush.localRoot, "manuscript");
	assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "v8\n");

	// 11. unbind invalidates grant, removes only binding; bind again writes bind invalidation marker.
	const confirmsBeforeUnbind = h.state.confirms;
	const unbind = envelope(await h.applyConnector({ action: "unbind" }));
	assert.equal(unbind.ok, true, JSON.stringify(unbind).slice(0, 800));
	assert.equal(unbind.outcome, "committed");
	assert.equal(h.state.confirms, confirmsBeforeUnbind + 1);
	const unbindData = unbind.result as Row;
	assert.equal(unbindData.grantInvalidated, true);
	assert.equal(existsSync(h.bindingPath()), false);
	const stateAfterUnbind = readOverleafGrantState(h.host.runtime.session.getBranch(), sessionId);
	assert.equal(stateAfterUnbind.activeGrant, null);
	assert.equal(stateAfterUnbind.latestRevocation?.reason, "unbind");
	const statusAfterUnbind = envelope(await h.readConnectors({ connector: "overleaf", action: "status" }));
	const statusAfterUnbindData = statusAfterUnbind.result as Row;
	assert.equal(statusAfterUnbindData.exists, false);
	assert.deepEqual(statusAfterUnbindData.grants.activeGrants, []);

	const rebindFromScratch = envelope(await h.applyConnector({ action: "bind", projectId: PROJECT }));
	assert.equal(rebindFromScratch.ok, true, JSON.stringify(rebindFromScratch).slice(0, 800));
	assert.equal(rebindFromScratch.outcome, "committed");
	assert.equal(readOverleafGrantState(h.host.runtime.session.getBranch(), sessionId).latestRevocation?.reason, "bind");
	assert.equal(readOverleafGrantState(h.host.runtime.session.getBranch(), sessionId).activeGrant, null);
});

test("host Overleaf collaborator protection: preview drift conflicts zero push, pull backs up local, binary PNG is base64 lossless", async (t) => {
	const pngA = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]),
		Buffer.from("png-a-payload"),
	]);
	const pngB = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x02]),
		Buffer.from("png-b-payload"),
	]);
	const pngC = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x03]),
		Buffer.from("png-c-payload"),
	]);
	const port = new MockOverleafPort(PROJECT);
	port.setRemote(PROJECT, "main.tex", "base\n");
	port.setRemote(PROJECT, "figures/plot.png", pngA);
	const fixture = buildFixture(t, {
		files: { "main.tex": "base\n", "figures/plot.png": pngA },
	});
	const h = await attachHost(t, fixture, { port });
	const bind = envelope(await h.applyConnector({ action: "bind", projectId: PROJECT }));
	assert.equal(bind.ok, true, JSON.stringify(bind).slice(0, 800));
	assert.equal(bind.outcome, "committed");
	assert.equal(h.state.confirms, 1);
	assert.equal(port.fetchCalls, 0);
	await verifyMatchingFiles(h);
	const bindingAfterBind = h.bindingJson();
	assert.equal(bindingAfterBind.baseline.files["main.tex"], sha("base\n"));
	assert.equal(bindingAfterBind.baseline.files["figures/plot.png"], sha(pngA));

	// Preview-then-hook remote drift must fail closed at host recheck: zero pushFiles and zero project writes.
	h.writeManuscript("main.tex", "local-1\n");
	const beforeDrift = snapshot(fixture.cwd);
	const pushCallsBeforeDrift = port.pushCalls;
	const bindingBeforeDrift = readFileSync(h.bindingPath(), "utf8");
	let hookCalls = 0;
	h.state.onDecision = () => {
		hookCalls += 1;
		port.setRemote(PROJECT, "coauthor.txt", "coauthor addition\n");
	};
	const drifted = envelope(await h.applyConnector({ action: "push" }));
	h.state.onDecision = null;
	assert.equal(hookCalls, 1);
	assert.equal(drifted.ok, false, JSON.stringify(drifted).slice(0, 800));
	assert.equal(drifted.error?.code, "CONFLICT");
	assert.equal(port.pushCalls, pushCallsBeforeDrift, "preview drift conflict must never call pushFiles");
	assert.equal(readFileSync(h.bindingPath(), "utf8"), bindingBeforeDrift, "conflict must not rewrite binding");
	assert.deepEqual(snapshot(fixture.cwd), beforeDrift);

	// Retrying after the drift still requires confirmation and preserves unrelated remote addition.
	const confirmsBeforeRetry = h.state.confirms;
	const retry = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(retry.ok, true, JSON.stringify(retry).slice(0, 800));
	assert.equal(retry.outcome, "committed");
	assert.equal(h.state.confirms, confirmsBeforeRetry + 1);
	assert.equal(port.pushCalls, 1);
	assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "local-1\n");
	assert.equal(port.remoteBytes(PROJECT, "coauthor.txt")?.toString("utf8"), "coauthor addition\n");

	// Pull remote changes: backs up old local files, overwrites and verifies readback (binary + text).
	port.setRemote(PROJECT, "main.tex", "remote-2\n");
	port.setRemote(PROJECT, "figures/plot.png", pngB);
	const oldLocalMain = h.readManuscript("main.tex");
	const oldLocalPng = h.readManuscript("figures/plot.png");
	const confirmsBeforePull = h.state.confirms;
	const pull = envelope(await h.applyConnector({ action: "pull" }));
	assert.equal(pull.ok, true, JSON.stringify(pull).slice(0, 800));
	assert.equal(pull.outcome, "committed");
	assert.equal(h.state.confirms, confirmsBeforePull + 1);
	const pullData = pull.result as Row;
	assert.equal(pullData.readback.verified, true);
	assert.deepEqual([...pullData.pull.written].sort(), ["coauthor.txt", "figures/plot.png", "main.tex"]);
	assert.ok((pullData.pull.created as string[]).includes("coauthor.txt"));
	assert.equal(h.readManuscript("main.tex").toString("utf8"), "remote-2\n");
	assert.deepEqual(h.readManuscript("figures/plot.png"), pngB);
	assert.equal(h.readManuscript("coauthor.txt").toString("utf8"), "coauthor addition\n");
	const pullBackup = join(fixture.project, pullData.backup.relativePath);
	assert.equal(existsSync(join(pullBackup, "manifest.json")), true);
	const pullManifest = JSON.parse(readFileSync(join(pullBackup, "manifest.json"), "utf8")) as Row;
	assert.equal(pullManifest.schemaVersion, "pg-overleaf-backup-1");
	assert.equal(pullManifest.operation, "pull");
	assert.deepEqual(oldLocalMain, Buffer.from("local-1\n"));
	assert.deepEqual(readFileSync(join(pullBackup, "main.tex")), Buffer.from("local-1\n"));
	assert.deepEqual(readFileSync(join(pullBackup, "figures/plot.png")), oldLocalPng);
	const manifestFiles = pullManifest.files as Row[];
	assert.deepEqual(manifestFiles.map((entry) => entry.path).sort(), ["figures/plot.png", "main.tex"]);
	assert.ok(typeof pullManifest.filesHash === "string" && pullManifest.filesHash.startsWith("sha256:"));

	// PNG push uses base64 lossless transport and readback/baseline updates.
	h.writeManuscript("figures/plot.png", pngC);
	const confirmsBeforePngPush = h.state.confirms;
	const pngPush = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(pngPush.ok, true, JSON.stringify(pngPush).slice(0, 800));
	assert.equal(pngPush.outcome, "committed");
	assert.equal(h.state.confirms, confirmsBeforePngPush + 1);
	assert.equal(port.pushCalls, 2);
	const pngPushData = pngPush.result as Row;
	assert.equal(pngPushData.readback.verified, true);
	assert.deepEqual(pngPushData.targetFiles, ["figures/plot.png"]);
	const pushedPng = port.lastPush?.files.find((file) => file.path === "figures/plot.png");
	assert.ok(pushedPng);
	assert.equal(pushedPng.encoding, "base64");
	assert.deepEqual(Buffer.from(pushedPng.content, "base64"), pngC);
	assert.equal(pushedPng.sha256, sha(pngC));
	assert.deepEqual(port.remoteBytes(PROJECT, "figures/plot.png"), pngC);
	assert.equal(h.bindingJson().baseline.files["figures/plot.png"], sha(pngC));
});

test("host Overleaf rejects unbound transfers, missing ports, invalid commands and denied confirmation", async (t) => {
	// A legacy config and live port do not establish the project binding.
	const disabledPort = new MockOverleafPort(PROJECT);
	const disabledFixture = buildFixture(t, {
		files: { "main.tex": "v1\n" },
		overleaf: { enabled: false, projectId: PROJECT },
	});
	const disabledHost = await attachHost(t, disabledFixture, { port: disabledPort });
	const disabledBefore = snapshot(disabledFixture.cwd);
	const statusDisabled = envelope(await disabledHost.readConnectors({ connector: "overleaf", action: "status" }));
	assert.equal(statusDisabled.ok, true, JSON.stringify(statusDisabled).slice(0, 800));
	assert.equal(statusDisabled.outcome, "read_only");
	const statusDisabledData = statusDisabled.result as Row;
	assert.equal(statusDisabledData.enabled, false);
	assert.equal(statusDisabledData.remote.available, false);
	assert.equal(statusDisabledData.remote.status, "unavailable");
	assert.equal(statusDisabledData.exists, false);
	const diffDisabled = envelope(await disabledHost.readConnectors({ connector: "overleaf", action: "diff" }));
	assert.equal(diffDisabled.ok, true, JSON.stringify(diffDisabled).slice(0, 800));
	const diffDisabledData = diffDisabled.result as Row;
	assert.equal(diffDisabledData.available, false);
	assert.equal(diffDisabledData.status, "unavailable");
	for (const payload of [{ action: "bind" }, { action: "bind", projectId: "invalid-project" }]) {
		const denied = envelope(await disabledHost.applyConnector(payload));
		assert.equal(denied.ok, false);
		assert.equal(denied.error?.code, "INVALID_INPUT");
		assert.match(denied.error?.message ?? "", /project ?id/i);
	}
	for (const action of ["push", "pull"]) {
		const denied = envelope(await disabledHost.applyConnector({ action }));
		assert.equal(denied.ok, false);
		assert.equal(denied.error?.code, "CONFLICT");
		assert.equal(denied.error?.details?.reason, "overleaf_not_bound");
	}
	assert.equal(disabledHost.state.confirms, 0);
	assert.equal(disabledPort.fetchCalls, 0);
	assert.equal(disabledPort.pushCalls, 0);
	assert.deepEqual(snapshot(disabledFixture.cwd), disabledBefore);

	// Local operations work without either the legacy config or a live port.
	const noPortFixture = buildFixture(t, { overleaf: false, files: { "main.tex": "v1\n" } });
	const noPortHost = await attachHost(t, noPortFixture, { port: null });
	const bound = envelope(await noPortHost.applyConnector({ action: "bind", projectId: PROJECT }));
	assert.equal(bound.ok, true);
	assert.equal(bound.outcome, "committed");
	assert.equal(noPortHost.state.confirms, 1);
	assert.deepEqual(noPortHost.bindingJson().baseline, { files: {} });
	const noPortBefore = snapshot(noPortFixture.cwd);
	const offlineStatus = envelope(await noPortHost.readConnectors({ connector: "overleaf", action: "status" }));
	assert.equal(offlineStatus.ok, true);
	assert.equal((offlineStatus.result as Row).enabled, true);
	assert.equal((offlineStatus.result as Row).portAvailable, false);
	assert.equal((offlineStatus.result as Row).remote.status, "unavailable");
	assert.equal((offlineStatus.result as Row).capabilities.push, false);
	for (const action of ["push", "pull"] as const) {
		const denied = envelope(await noPortHost.applyConnector({ action }));
		assert.equal(denied.ok, false, `${action}: ${JSON.stringify(denied).slice(0, 400)}`);
		assert.equal(denied.error?.code, "DISABLED");
	}
	assert.equal(noPortHost.state.confirms, 1);
	assert.deepEqual(snapshot(noPortFixture.cwd), noPortBefore);
	const revokeNoPort = envelope(await noPortHost.applyConnector({ action: "revoke" }));
	assert.equal(revokeNoPort.ok, true, JSON.stringify(revokeNoPort).slice(0, 800));
	assert.equal(revokeNoPort.outcome, "committed");
	assert.equal(noPortHost.state.confirms, 2);
	assert.equal((revokeNoPort.result as Row).hadActiveGrant, false);
	assert.deepEqual(snapshot(noPortFixture.cwd), noPortBefore);
	const unbindNoPort = envelope(await noPortHost.applyConnector({ action: "unbind" }));
	assert.equal(unbindNoPort.outcome, "committed");
	assert.equal(noPortHost.state.confirms, 3);
	assert.equal(existsSync(noPortHost.bindingPath()), false);

	// Unknown action/connector, git not wired, read-only actions via apply.
	const port = new MockOverleafPort(PROJECT);
	const fixture = buildFixture(t, { files: { "main.tex": "v1\n" } });
	const h = await attachHost(t, fixture, { port });
	const before = snapshot(fixture.cwd);
	const mismatch = envelope(await h.applyConnector({ action: "bind", projectId: "abcdefabcdefabcdefabcde5" }));
	assert.equal(mismatch.ok, false);
	assert.equal(mismatch.error?.code, "CONFLICT");
	assert.equal(mismatch.error?.details?.reason, "project_id_mismatch");
	const unknownAction = envelope(await h.applyConnector({ action: "pwn" }));
	assert.equal(unknownAction.ok, false);
	assert.match(unknownAction.error?.code ?? "", /DISABLED|INVALID_INPUT/);
	const sshActionOnOverleaf = envelope(await h.applyConnector({ action: "upload" }));
	assert.equal(sshActionOnOverleaf.ok, false);
	assert.equal(sshActionOnOverleaf.error?.code, "INVALID_INPUT");
	assert.match(sshActionOnOverleaf.error?.message ?? "", /unsupported overleaf action/i);
	const unknownConnector = envelope(
		await h.host.runtime.executeTool(APPLY, {
			op: "connector",
			payload: { connector: "ftp", action: "status" },
		}),
	);
	assert.equal(unknownConnector.ok, false);
	assert.equal(unknownConnector.error?.code, "INVALID_INPUT");
	const gitApply = envelope(
		await h.host.runtime.executeTool(APPLY, {
			op: "connector",
			payload: { connector: "git", action: "status" },
		}),
	);
	assert.equal(gitApply.ok, false);
	assert.equal(gitApply.error?.code, "DISABLED");
	assert.match(gitApply.error?.message ?? "", /not wired in 0\.0\.11/i);
	for (const action of ["status", "diff"] as const) {
		const readOnlyViaApply = envelope(await h.applyConnector({ action }));
		assert.equal(readOnlyViaApply.ok, false);
		assert.equal(readOnlyViaApply.error?.code, "INVALID_INPUT");
		assert.match(readOnlyViaApply.error?.message ?? "", /workflow_read inspect/i);
	}
	const inspectGit = envelope(await h.readConnectors({ connector: "git", action: "status" }));
	assert.equal(inspectGit.ok, false);
	assert.equal(inspectGit.error?.code, "DISABLED");
	const inspectWriteOverleaf = envelope(await h.readConnectors({ connector: "overleaf", action: "push" }));
	assert.equal(inspectWriteOverleaf.ok, false);
	assert.match(inspectWriteOverleaf.error?.code ?? "", /UNAUTHORIZED|INVALID_INPUT/);
	const inspectUnknownOverleaf = envelope(await h.readConnectors({ connector: "overleaf", action: "pwn" }));
	assert.equal(inspectUnknownOverleaf.ok, false);
	assert.equal(inspectUnknownOverleaf.error?.code, "INVALID_INPUT");
	assert.equal(h.state.confirms, 0);
	assert.equal(port.fetchCalls, 0);
	assert.equal(port.pushCalls, 0);
	assert.deepEqual(snapshot(fixture.cwd), before);

	// Denied bind confirmation writes nothing.
	h.state.action = "deny";
	const deniedBind = envelope(await h.applyConnector({ action: "bind", projectId: PROJECT }));
	assert.equal(deniedBind.ok, false);
	assert.equal(deniedBind.error?.code, "USER_CANCELLED");
	assert.equal(h.state.confirms, 1);
	assert.equal(existsSync(h.bindingPath()), false);
	assert.deepEqual(snapshot(fixture.cwd), before);
});

test("Overleaf session grant branch: pure in-memory restore/compaction/new-session semantics plus host restore/new session", async (t) => {
	const pureSessionId = "session-a";
	const grantData = {
		optIn: true as const,
		accountDigest: sha("fixture-account"),
		schemaVersion: "pg-overleaf-push-grant-1" as const,
		sessionId: pureSessionId,
		projectId: PROJECT,
		localRoot: "project",
		bindingFileHash: `sha256:${"a".repeat(64)}`,
		remoteRevision: "rev-1",
		scopeDigest: computeOverleafPushScopeDigest(PROJECT, "project", "rev-1", ["main.tex"]),
		grantedAt: "2026-12-29T00:00:00.000Z",
		previewDigest: `sha256:${"b".repeat(64)}`,
	};
	const entry = (customType: string, data: unknown, id: string) => ({
		id,
		parentId: null,
		type: "custom",
		customType,
		data,
		timestamp: "2026-12-29T00:00:00.000Z",
	});
	assert.equal(readOverleafGrantState(undefined, pureSessionId).activeGrant, null);
	assert.equal(readOverleafGrantState([], pureSessionId).activeGrant, null);
	assert.deepEqual(
		readOverleafGrantState([entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grantData, "g1")], pureSessionId).activeGrant,
		grantData,
	);
	// Legacy grants without sessionId are invalid; grants from another session/fork never match.
	const { sessionId: _removedSessionId, ...legacyGrant } = grantData;
	assert.equal(
		readOverleafGrantState([entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, legacyGrant, "g1")], pureSessionId).activeGrant,
		null,
	);
	assert.equal(
		readOverleafGrantState([entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grantData, "g1")], "session-b").activeGrant,
		null,
	);
	// Compaction/model change entries do not disturb grants; branch restore preserves order.
	const compactionLike = { id: "c1", parentId: null, type: "compaction", timestamp: "2026-12-29T00:00:01.000Z" };
	const modelLike = { id: "m1", parentId: null, type: "model_change", timestamp: "2026-12-29T00:00:02.000Z" };
	assert.equal(
		readOverleafGrantState(
			[compactionLike, entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grantData, "g1"), modelLike],
			pureSessionId,
		).activeGrant?.remoteRevision,
		"rev-1",
	);
	// Latest grant wins; invalidation clears; new grant after invalidation becomes active.
	const grant2 = {
		...grantData,
		remoteRevision: "rev-2",
		scopeDigest: computeOverleafPushScopeDigest(PROJECT, "project", "rev-2", ["main.tex"]),
	};
	const state2 = readOverleafGrantState(
		[entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grantData, "g1"), entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grant2, "g2")],
		pureSessionId,
	);
	assert.equal(state2.activeGrant?.remoteRevision, "rev-2");
	assert.equal(state2.grantCount, 2);
	const invalidated = readOverleafGrantState(
		[
			entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grant2, "g2"),
			entry(
				OVERLEAF_GRANT_INVALIDATION_CUSTOM_TYPE,
				{ reason: "bind", invalidatedAt: "2026-12-29T00:00:03.000Z" },
				"i1",
			),
		],
		pureSessionId,
	);
	assert.equal(invalidated.activeGrant, null);
	assert.equal(invalidated.latestRevocation?.reason, "bind");
	assert.equal(invalidated.invalidationCount, 1);
	assert.equal(
		readOverleafGrantState(
			[
				entry(OVERLEAF_GRANT_INVALIDATION_CUSTOM_TYPE, { reason: "revoke" }, "i0"),
				entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grant2, "g2"),
			],
			pureSessionId,
		).activeGrant?.remoteRevision,
		"rev-2",
	);
	// Malformed latest grant resets rather than resurrecting an older grant.
	assert.equal(
		readOverleafGrantState(
			[
				entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grantData, "g1"),
				entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, { schemaVersion: "wrong" }, "g2"),
			],
			pureSessionId,
		).activeGrant,
		null,
	);
	const { sessionId: _publicSessionId, ...publicGrant } = grantData;
	assert.deepEqual(
		summarizeOverleafGrants(
			[entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grantData, "g1")],
			pureSessionId,
			grantData.bindingFileHash,
		).activeGrants,
		[publicGrant],
	);
	// Filtered bindingFileHash or other session yields no active grant; revoked only when no active grant remains.
	assert.deepEqual(
		summarizeOverleafGrants(
			[entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grantData, "g1")],
			pureSessionId,
			`sha256:${"f".repeat(64)}`,
		).activeGrants,
		[],
	);
	assert.deepEqual(
		summarizeOverleafGrants(
			[entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grantData, "g1")],
			"session-b",
			grantData.bindingFileHash,
		).activeGrants,
		[],
	);
	const historyRevoked = summarizeOverleafGrants(
		[
			entry(OVERLEAF_GRANT_INVALIDATION_CUSTOM_TYPE, { reason: "bind" }, "i0"),
			entry(OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grantData, "g1"),
		],
		pureSessionId,
		grantData.bindingFileHash,
	);
	assert.equal(historyRevoked.activeGrants.length, 1);
	assert.equal(historyRevoked.revoked, false, "historical invalidation must not mark a live grant revoked");

	// Host end-to-end: new session has empty branch (confirm required); restored branch reuses grant (skip confirm).
	const port = new MockOverleafPort(PROJECT);
	const fixture = buildFixture(t, { files: { "main.tex": "s1\n" } });
	const host1 = await attachHost(t, fixture, { port });
	const bind1 = envelope(await host1.applyConnector({ action: "bind", projectId: PROJECT }));
	assert.equal(bind1.ok, true, JSON.stringify(bind1).slice(0, 800));
	assert.equal(host1.state.confirms, 1);
	host1.writeManuscript("main.tex", "s2\n");
	const push1 = envelope(await host1.applyConnector({ action: "push" }));
	assert.equal(push1.ok, true, JSON.stringify(push1).slice(0, 800));
	assert.equal(host1.state.confirms, 2);
	assert.equal(port.pushCalls, 1);
	assert.ok(readOverleafGrantState(host1.host.runtime.session.getBranch(), host1.host.runtime.session.id).activeGrant);
	await disposeHandle(fixture, host1);

	// New session (fresh empty branch): no inherited grant → confirmation required.
	host1.writeManuscript("main.tex", "s3\n");
	const host2 = await attachHost(t, fixture, { port });
	const confirmsNewSession = host2.state.confirms;
	const pushNewSession = envelope(await host2.applyConnector({ action: "push" }));
	assert.equal(pushNewSession.ok, true, JSON.stringify(pushNewSession).slice(0, 800));
	assert.equal(pushNewSession.outcome, "committed");
	assert.equal(host2.state.confirms, confirmsNewSession + 1, "new session must not inherit the push grant");
	assert.equal(port.pushCalls, 2);
	assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "s3\n");
	assert.ok(readOverleafGrantState(host2.host.runtime.session.getBranch(), host2.host.runtime.session.id).activeGrant);

	// Simulate restore/restart of the same conversation branch: seed a new host with the branch custom entries.
	const customBranch = host2.host.runtime.session
		.getBranch()
		.filter((branchEntry) => branchEntry.type === "custom" && branchEntry.customType !== undefined)
		.map((branchEntry, index) => ({
			type: "custom" as const,
			customType: branchEntry.customType!,
			data: branchEntry.data,
			id: `seed-${index + 1}`,
			parentId: index === 0 ? null : `seed-${index}`,
			timestamp: branchEntry.timestamp ?? "2026-12-29T00:00:00.000Z",
		}));
	assert.ok(customBranch.some((entry) => entry.customType === OVERLEAF_PUSH_GRANT_CUSTOM_TYPE));
	await disposeHandle(fixture, host2);

	host2.writeManuscript("main.tex", "s4\n");
	const restoredManager = SessionManager.inMemory(
		fixture.cwd,
		{ id: host2.host.runtime.session.id },
		customBranch as never,
	);
	const host3 = await attachHost(t, fixture, { port, sessionManager: restoredManager });
	const confirmsRestored = host3.state.confirms;
	const pushRestored = envelope(await host3.applyConnector({ action: "push" }));
	assert.equal(pushRestored.ok, true, JSON.stringify(pushRestored).slice(0, 800));
	assert.equal(pushRestored.outcome, "committed");
	assert.equal(host3.state.confirms, confirmsRestored, "restored branch must reuse the persisted push grant");
	assert.equal(port.pushCalls, 3);
	assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "s4\n");
});

test("Overleaf push confirmation skip requires an explicit session-grant requirement on connector/overleaf push", () => {
	const payload = { connector: "overleaf", action: "push" };
	assert.equal(
		canSkipWorkflowApplyConfirmation(
			{ skipConfirm: true, confirmRequirement: "session-grant" },
			"connector",
			payload,
		),
		true,
	);
	assert.equal(canSkipWorkflowApplyConfirmation({ skipConfirm: true }, "connector", payload), false);
	assert.equal(
		canSkipWorkflowApplyConfirmation({ skipConfirm: true, confirmRequirement: "required" }, "connector", payload),
		false,
	);
	assert.equal(
		canSkipWorkflowApplyConfirmation({ skipConfirm: true, confirmRequirement: "session-grant" }, "connector", {
			connector: "overleaf",
			action: "pull",
		}),
		false,
	);
	assert.equal(
		canSkipWorkflowApplyConfirmation({ skipConfirm: true, confirmRequirement: "session-grant" }, "connector", {
			connector: "ssh",
			action: "push",
		}),
		false,
	);
	assert.equal(
		canSkipWorkflowApplyConfirmation({ skipConfirm: true, confirmRequirement: "session-grant" }, "record", payload),
		false,
	);
});

test("Overleaf push grants are session-bound: a fork carrying the parent grant requires fresh confirmation with zero remote writes on denial", async (t) => {
	const port = new MockOverleafPort(PROJECT);
	const fixture = buildFixture(t, { files: { "main.tex": "fork-1\n" } });
	const host1 = await attachHost(t, fixture, { port });
	assert.equal(envelope(await host1.applyConnector({ action: "bind", projectId: PROJECT })).ok, true);
	host1.writeManuscript("main.tex", "fork-2\n");
	const push1 = envelope(await host1.applyConnector({ action: "push" }));
	assert.equal(push1.ok, true, JSON.stringify(push1).slice(0, 800));
	assert.equal(port.pushCalls, 1);
	const parentSessionId = host1.host.runtime.session.id;
	const parentBranch = host1.host.runtime.session.getBranch();
	const parentGrant = parentBranch.find(
		(entry) => entry.type === "custom" && entry.customType === OVERLEAF_PUSH_GRANT_CUSTOM_TYPE,
	) as Row | undefined;
	assert.ok(parentGrant);
	assert.equal((parentGrant.data as Row).sessionId, parentSessionId);
	const customBranch = parentBranch
		.filter((branchEntry) => branchEntry.type === "custom" && branchEntry.customType !== undefined)
		.map((branchEntry, index) => ({
			type: "custom" as const,
			customType: branchEntry.customType!,
			data: branchEntry.data,
			id: `fork-seed-${index + 1}`,
			parentId: index === 0 ? null : `fork-seed-${index}`,
			timestamp: branchEntry.timestamp ?? "2026-12-29T00:00:00.000Z",
		}));
	await disposeHandle(fixture, host1);
	const forkManager = SessionManager.inMemory(fixture.cwd, { id: "fork-session-child" }, customBranch as never);
	const host2 = await attachHost(t, fixture, { port, sessionManager: forkManager });
	assert.equal(host2.host.runtime.session.id, "fork-session-child");
	assert.notEqual(host2.host.runtime.session.id, parentSessionId);
	// The branch still contains the parent grant entry, but it is not active for the fork session.
	assert.ok(
		host2.host.runtime.session
			.getBranch()
			.some(
				(entry) =>
					entry.type === "custom" &&
					entry.customType === OVERLEAF_PUSH_GRANT_CUSTOM_TYPE &&
					(entry.data as Row).sessionId === parentSessionId,
			),
	);
	assert.equal(
		readOverleafGrantState(host2.host.runtime.session.getBranch(), host2.host.runtime.session.id).activeGrant,
		null,
	);
	const statusFork = envelope(await host2.readConnectors({ connector: "overleaf", action: "status" }));
	assert.equal(statusFork.ok, true, JSON.stringify(statusFork).slice(0, 800));
	assert.deepEqual((statusFork.result as Row).grants.activeGrants, []);
	host2.writeManuscript("main.tex", "fork-3\n");
	host2.state.action = "deny";
	const confirmsBeforeDenied = host2.state.confirms;
	const denied = envelope(await host2.applyConnector({ action: "push" }));
	assert.equal(denied.ok, false);
	assert.equal(denied.error?.code, "USER_CANCELLED");
	assert.equal(host2.state.confirms, confirmsBeforeDenied + 1, "forked session must require confirmation");
	assert.equal(port.pushCalls, 1, "denied fork push must not call pushFiles");
	assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "fork-2\n");
	host2.state.action = "approve";
	const allowed = envelope(await host2.applyConnector({ action: "push" }));
	assert.equal(allowed.ok, true, JSON.stringify(allowed).slice(0, 800));
	assert.equal(allowed.outcome, "committed");
	assert.equal(host2.state.confirms, confirmsBeforeDenied + 2);
	assert.equal(port.pushCalls, 2);
	assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "fork-3\n");
	const childState = readOverleafGrantState(host2.host.runtime.session.getBranch(), host2.host.runtime.session.id);
	assert.equal(childState.activeGrant?.sessionId, "fork-session-child");
});

test("Overleaf push grant scope binds actual targetFiles: subset push then wider push requires confirmation and denial writes zero remote", async (t) => {
	const port = new MockOverleafPort(PROJECT);
	port.setRemote(PROJECT, "main.tex", "base-main\n");
	port.setRemote(PROJECT, "extra.tex", "base-extra\n");
	const fixture = buildFixture(t, {
		files: { "main.tex": "base-main\n", "extra.tex": "base-extra\n" },
	});
	const h = await attachHost(t, fixture, { port });
	const bind = envelope(await h.applyConnector({ action: "bind", projectId: PROJECT }));
	assert.equal(bind.ok, true, JSON.stringify(bind).slice(0, 800));
	assert.equal(h.state.confirms, 1);
	await verifyMatchingFiles(h);
	h.writeManuscript("main.tex", "m-2\n");
	const subsetPush = envelope(await h.applyConnector({ action: "push", paths: ["main.tex"] }));
	assert.equal(subsetPush.ok, true, JSON.stringify(subsetPush).slice(0, 800));
	assert.equal(h.state.confirms, 3);
	assert.equal(port.pushCalls, 1);
	const subsetData = subsetPush.result as Row;
	assert.deepEqual(subsetData.targetFiles, ["main.tex"]);
	const grant1 = readOverleafGrantState(h.host.runtime.session.getBranch(), h.host.runtime.session.id).activeGrant;
	assert.ok(grant1);
	assert.equal(port.remoteRevision(PROJECT), "rev-3");
	assert.equal(grant1.scopeDigest, computeOverleafPushScopeDigest(PROJECT, "project", "rev-3", ["main.tex"]));
	const statusSubset = envelope(await h.readConnectors({ connector: "overleaf", action: "status" }));
	assert.equal(statusSubset.ok, true);
	assert.equal((statusSubset.result as Row).grants.activeGrants.length, 1);
	assert.equal((statusSubset.result as Row).grants.activeGrants[0].scopeDigest, grant1.scopeDigest);

	// Wider target set (extra.tex) must not reuse the main.tex-only grant.
	h.writeManuscript("extra.tex", "extra-2\n");
	h.state.action = "deny";
	const confirmsBeforeDenied = h.state.confirms;
	const denied = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(denied.ok, false);
	assert.equal(denied.error?.code, "USER_CANCELLED");
	assert.equal(h.state.confirms, confirmsBeforeDenied + 1, "wider targetFile scope requires confirmation");
	assert.equal(port.pushCalls, 1, "denied wider push must perform zero remote writes");
	assert.equal(port.remoteBytes(PROJECT, "extra.tex")?.toString("utf8"), "base-extra\n");
	assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "m-2\n");
	h.state.action = "approve";
	const wider = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(wider.ok, true, JSON.stringify(wider).slice(0, 800));
	assert.equal(h.state.confirms, confirmsBeforeDenied + 2);
	assert.equal(port.pushCalls, 2);
	const widerData = wider.result as Row;
	assert.deepEqual(widerData.targetFiles, ["extra.tex"]);
	assert.equal(port.remoteBytes(PROJECT, "extra.tex")?.toString("utf8"), "extra-2\n");
	const grant2 = readOverleafGrantState(h.host.runtime.session.getBranch(), h.host.runtime.session.id).activeGrant;
	assert.ok(grant2);
	assert.equal(
		grant2.scopeDigest,
		computeOverleafPushScopeDigest(PROJECT, "project", port.remoteRevision(PROJECT), ["extra.tex"]),
	);
	assert.notEqual(grant2.scopeDigest, grant1.scopeDigest);
});

test("Overleaf grants track pull changes, survive unchanged local bind and require approval on remote drift", async (t) => {
	const port = new MockOverleafPort(PROJECT);
	port.setRemote(PROJECT, "main.tex", "base\n");
	const fixture = buildFixture(t, { files: { "main.tex": "base\n" } });
	const h = await attachHost(t, fixture, { port });
	assert.equal(envelope(await h.applyConnector({ action: "bind", projectId: PROJECT })).ok, true);
	await verifyMatchingFiles(h);
	h.writeManuscript("main.tex", "v2\n");
	const push1 = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(push1.ok, true, JSON.stringify(push1).slice(0, 800));
	assert.equal(port.pushCalls, 1);
	const statusGrant = envelope(await h.readConnectors({ connector: "overleaf", action: "status" }));
	assert.equal((statusGrant.result as Row).grants.activeGrants.length, 1);
	assert.equal((statusGrant.result as Row).grants.revoked, false);
	const bindingHashBeforePull = (push1.result as Row).bindingFileHash;
	assert.equal(typeof bindingHashBeforePull, "string");

	// Pull changes bindingFileHash without touching the grant; inspect must not show the stale grant active.
	port.setRemote(PROJECT, "main.tex", "remote-3\n");
	const confirmsBeforePull = h.state.confirms;
	const pull = envelope(await h.applyConnector({ action: "pull" }));
	assert.equal(pull.ok, true, JSON.stringify(pull).slice(0, 800));
	assert.equal(h.state.confirms, confirmsBeforePull + 1);
	assert.equal(port.pushCalls, 1);
	assert.notEqual((pull.result as Row).bindingFileHash, bindingHashBeforePull);
	const statusAfterPull = envelope(await h.readConnectors({ connector: "overleaf", action: "status" }));
	const grantsAfterPull = (statusAfterPull.result as Row).grants as Row;
	assert.deepEqual(grantsAfterPull.activeGrants, []);
	assert.equal(grantsAfterPull.revoked, false);
	h.writeManuscript("main.tex", "local-4\n");
	const confirmsBeforePush2 = h.state.confirms;
	const push2 = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(push2.ok, true, JSON.stringify(push2).slice(0, 800));
	assert.equal(
		h.state.confirms,
		confirmsBeforePush2 + 1,
		"grant bound to old bindingFileHash must require confirmation",
	);
	assert.equal(port.pushCalls, 2);
	const statusGrant2 = envelope(await h.readConnectors({ connector: "overleaf", action: "status" }));
	assert.equal((statusGrant2.result as Row).grants.activeGrants.length, 1);
	const bindingHashBeforeRefresh = (push2.result as Row).bindingFileHash;
	assert.equal(typeof bindingHashBeforeRefresh, "string");

	// A local bind cannot observe collaborator changes or manufacture a new baseline.
	port.setRemote(PROJECT, "remote-only.txt", "remote\n");
	const confirmsBeforeRefresh = h.state.confirms;
	const fetchesBeforeRefresh = port.fetchCalls;
	const beforeRefresh = snapshot(fixture.cwd);
	const refresh = envelope(await h.applyConnector({ action: "bind", projectId: PROJECT }));
	assert.equal(refresh.ok, true, JSON.stringify(refresh).slice(0, 800));
	assert.equal(h.state.confirms, confirmsBeforeRefresh + 1);
	assert.equal(refresh.outcome, "read_only");
	assert.equal((refresh.result as Row).bindingFileHash, bindingHashBeforeRefresh);
	assert.equal(port.fetchCalls, fetchesBeforeRefresh);
	assert.deepEqual(snapshot(fixture.cwd), beforeRefresh);
	const statusAfterRefresh = envelope(await h.readConnectors({ connector: "overleaf", action: "status" }));
	const grantsAfterRefresh = (statusAfterRefresh.result as Row).grants as Row;
	assert.deepEqual(grantsAfterRefresh.activeGrants, (statusGrant2.result as Row).grants.activeGrants);
	assert.equal(grantsAfterRefresh.revoked, false);
	h.writeManuscript("main.tex", "local-5\n");
	const confirmsBeforePush3 = h.state.confirms;
	const push3 = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(push3.ok, true, JSON.stringify(push3).slice(0, 800));
	assert.equal(h.state.confirms, confirmsBeforePush3 + 1, "remote drift must require fresh confirmation");
	assert.equal(port.pushCalls, 3);
});

test("Overleaf bind/unbind fail closed when an active session grant must be invalidated and appendSessionEntry is unavailable", async (t) => {
	const port = new MockOverleafPort(PROJECT);
	const fixture = buildFixture(t, { files: { "main.tex": "v1\n" } });
	const h = await attachHost(t, fixture, { port });
	assert.equal(envelope(await h.applyConnector({ action: "bind", projectId: PROJECT })).ok, true);
	h.writeManuscript("main.tex", "v2\n");
	const push = envelope(await h.applyConnector({ action: "push" }));
	assert.equal(push.ok, true, JSON.stringify(push).slice(0, 800));
	const loaded = loadWorkflowConfig(fixture.agentDir, fixture.cwd);
	if (!loaded.ok) throw new Error(loaded.message);
	const entries = h.host.runtime.session.getBranch();
	const sessionId = h.host.runtime.session.id;
	const clock = { now: () => "2026-12-29T00:00:00.000Z" };
	const before = snapshot(fixture.cwd);
	const fetchBefore = port.fetchCalls;
	const pushBefore = port.pushCalls;
	const baseCtx = {
		agentDir: fixture.agentDir,
		workspace: fixture.cwd,
		sessionId,
		readSessionEntries: () => entries,
		connectorPorts: { overleaf: port },
	};
	for (const payload of [
		{ connector: "overleaf", action: "bind", projectId: PROJECT, rebind: true, localRoot: "project" },
		{ connector: "overleaf", action: "unbind" },
	] as const) {
		let caught: unknown;
		try {
			await withReadRoots([fixture.cwd, fixture.project], () =>
				prepareConnectorApply({
					config: loaded.value,
					clock,
					ctx: baseCtx as never,
					payload,
				}),
			);
		} catch (error) {
			caught = error;
		}
		assert.ok(caught, `${payload.action} must fail closed without appendSessionEntry`);
		assert.equal((caught as { code?: string }).code, "CONFLICT");
		assert.match(
			String((caught as { message?: string }).message ?? ""),
			/session branch append callback is unavailable|fail-closed/,
		);
	}
	assert.equal(port.fetchCalls, fetchBefore);
	assert.equal(port.pushCalls, pushBefore);
	assert.deepEqual(snapshot(fixture.cwd), before);

	// Without an active grant, bind/unbind preparation can proceed (no grant invalidation is required).
	for (const payload of [
		{ connector: "overleaf", action: "bind", projectId: PROJECT, rebind: true, localRoot: "project" },
		{ connector: "overleaf", action: "unbind" },
	] as const) {
		const prepared: PreparedHostApply = await withReadRoots(
			[fixture.cwd, fixture.project],
			async (): Promise<PreparedHostApply> =>
				await prepareConnectorApply({
					config: loaded.value,
					clock,
					ctx: { ...baseCtx, readSessionEntries: () => [] } as never,
					payload,
				}),
		);
		assert.equal(typeof prepared.apply, "function");
	}
});

test("Overleaf dialog checks the bound project once after approval and on explicit retry without changing the manuscript", async (t) => {
	const port = new MockOverleafPort(PROJECT);
	const fx = buildFixture(t, { files: { "main.tex": "draft\n" } });
	const h = await attachHost(t, fx, { port });
	const calls: string[] = [];
	const messages: string[] = [];
	let choice = "Bind project";
	const open = () =>
		configureOverleaf({
			agentDir: fx.agentDir,
			workflow: "local",
			overleafClientAvailable: true,
			sshSettings: { offline: false },
			executeTool: async (tool, args) => {
				const payload = (args as Row).payload;
				calls.push(payload.action);
				if (payload.action === "diff") assert.equal(payload.projectId, PROJECT);
				const response = await h.host.runtime.executeTool(tool, args);
				if (payload.action === "diff") assert.equal(envelope(response).ok, true);
				return response;
			},
			ui: {
				async select(_title, options) {
					assert.ok(options.includes(choice), options.join(" "));
					return choice;
				},
				async input(title, hidden) {
					if (title.includes("Step 2/2")) {
						assert.equal(hidden, true);
						return "synthetic-session2";
					}
					assert.equal(hidden, undefined);
					return PROJECT;
				},
			},
			line(text) {
				messages.push(text);
			},
		});
	await open();
	assert.deepEqual(calls, ["status", "bind", "diff"]);
	assert.match(messages.at(-1)!, /Remote · Verified/);
	const profile = join(fx.agentDir, "overleaf-session");
	assert.equal(statSync(profile).mode & 0o777, 0o600);
	assert.deepEqual(JSON.parse(readFileSync(profile, "utf8")), {
		cookie: { overleaf_session2: "synthetic-session2" },
		csrf: "",
	});
	assert.doesNotMatch(messages.join("\n"), /synthetic-session2/);
	assert.equal(port.fetchCalls, 1);
	const before = snapshot(fx.cwd);
	choice = "Verify access";
	await open();
	const wrong = envelope(
		await h.readConnectors({
			connector: "overleaf",
			action: "diff",
			projectId: PROJECT === "0".repeat(24) ? "1".repeat(24) : "0".repeat(24),
		}),
	);
	assert.equal(wrong.ok, false);
	assert.equal(port.fetchCalls, 2);
	assert.equal(port.pushCalls, 0);
	assert.equal(h.state.confirms, 1);
	assert.deepEqual(snapshot(fx.cwd), before);
});
