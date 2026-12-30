import assert from "node:assert/strict";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
	applyBind,
	applyPull,
	applyPush,
	applyUnbind,
	computeDiff,
	OVERLEAF_BINDING_RELATIVE_PATH,
	overleafStatus,
	previewBind,
	previewDiff,
	previewPull,
	previewPush,
	previewUnbind,
} from "../src/engine/connectors/overleaf.ts";
import type {
	OverleafRemoteFile,
	OverleafRemoteSnapshot,
	OverleafTransportPort,
} from "../src/engine/contracts/connectors.ts";
import type { WorkflowResult } from "../src/engine/contracts/ports.ts";
import { withReadRoots, withWriteAccess } from "../src/engine/files.ts";
import { failResult, okRead } from "../src/engine/result.ts";
import { formatJson, sha256Hex } from "../src/engine/storage/index.ts";

type Row = Record<string, unknown>;

const clock = { now: () => "2026-12-29T10:00:00.000Z" };

const config = { enabled: true } as const;
const firstProject = "0123456789abcdef01234567",
	secondProject = "1123456789abcdef01234567",
	customProject = "2123456789abcdef01234567",
	legacyProject = "3123456789abcdef01234567";

let writeSequence = 0;

function writeContext(root: string) {
	const sequence = ++writeSequence;
	return {
		projectRoot: root,
		sessionId: "stage3-overleaf",
		toolCallId: `stage3-overleaf-${sequence}`,
		digest: `stage3-overleaf-digest-${sequence}`,
		assertActive() {},
		unchanged: () => true,
	};
}

function checked<T>(result: WorkflowResult<T>): T {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return (result as { ok: true; data: T }).data;
}

function failed(
	result: WorkflowResult<unknown>,
	pattern?: RegExp,
): { code: string; message: string; outcome: string; details?: Row } {
	assert.equal(result.ok, false, "expected a failure result");
	const error = result as { ok: false; error: { code: string; message: string; details?: Row }; outcome: string };
	if (pattern) assert.match(error.error.message, pattern);
	return { ...error.error, outcome: error.outcome };
}

function sha(data: string | Buffer): string {
	return `sha256:${sha256Hex(data)}`;
}

async function inRoot<T>(root: string, fn: () => Promise<T> | T): Promise<T> {
	return await withReadRoots([root], fn);
}

async function applyInRoot<T>(root: string, fn: () => Promise<T> | T): Promise<T> {
	return await withReadRoots([root], () => withWriteAccess(writeContext(root), fn));
}

interface StoredRemoteFile {
	readonly bytes: Buffer;
}

interface MockProject {
	readonly files: Map<string, StoredRemoteFile>;
	revision: number;
}

class MockOverleafPort implements OverleafTransportPort {
	readonly kind = "overleaf" as const;

	disabled = false;
	authStatus: OverleafTransportPort["authStatus"] = "unverified";

	readonly projects = new Map<string, MockProject>();

	pushCalls = 0;

	fetchCalls = 0;

	lastPush: {
		readonly projectId: string;
		readonly baseRevision: string;
		readonly files: readonly OverleafRemoteFile[];
	} | null = null;

	failPush: WorkflowResult<{ revision: string; requestId: string; files: readonly OverleafRemoteFile[] }> | null =
		null;

	failNextFetch: WorkflowResult<OverleafRemoteSnapshot> | null = null;

	beforePush:
		| ((input: { readonly baseRevision: string; readonly files: readonly OverleafRemoteFile[] }) => void)
		| null = null;

	constructor(projectId: string) {
		this.projects.set(projectId, { files: new Map(), revision: 0 });
	}

	setRemote(projectId: string, path: string, bytes: Buffer | string): void {
		const project = this.project(projectId);
		project.files.set(path, { bytes: Buffer.from(bytes) });
		project.revision += 1;
	}

	removeRemote(projectId: string, path: string): void {
		const project = this.project(projectId);
		project.files.delete(path);
		project.revision += 1;
	}

	remoteBytes(projectId: string, path: string): Buffer | undefined {
		return this.project(projectId).files.get(path)?.bytes;
	}

	remoteRevision(projectId: string): string {
		return `rev-${this.project(projectId).revision}`;
	}

	private project(projectId: string): MockProject {
		let project = this.projects.get(projectId);
		if (!project) {
			project = { files: new Map(), revision: 0 };
			this.projects.set(projectId, project);
		}
		return project;
	}

	async fetchSnapshot(input: { readonly projectId: string }): Promise<WorkflowResult<OverleafRemoteSnapshot>> {
		this.fetchCalls += 1;
		if (this.failNextFetch !== null) {
			const failure = this.failNextFetch;
			this.failNextFetch = null;
			return failure;
		}
		const project = this.project(input.projectId);
		const files: OverleafRemoteFile[] = [...project.files.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([path, stored]) => {
				const encoded = encodeBytes(stored.bytes);
				return {
					path,
					content: encoded.content,
					sha256: sha(stored.bytes),
					encoding: encoded.encoding,
				};
			});
		return okRead({
			projectId: input.projectId,
			revision: `rev-${project.revision}`,
			files,
		});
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
		if (this.beforePush !== null) this.beforePush(input);
		if (this.failPush !== null) return this.failPush;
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

function encodeBytes(bytes: Buffer): { readonly encoding: "utf8" | "base64"; readonly content: string } {
	if (bytes.includes(0)) return { encoding: "base64", content: bytes.toString("base64") };
	const text = bytes.toString("utf8");
	if (!Buffer.from(text, "utf8").equals(bytes)) return { encoding: "base64", content: bytes.toString("base64") };
	return { encoding: "utf8", content: text };
}

function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "stage3-overleaf-"));
	mkdirSync(join(root, "project", "figures"), { recursive: true });
	return root;
}

async function cleanup(root: string): Promise<void> {
	rmSync(root, { recursive: true, force: true });
}

function bindingJson(root: string): Row {
	return JSON.parse(readFileSync(join(root, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/")), "utf8")) as Row;
}

// Tests that exercise three-way merging start with an approved pull of matching bytes.
async function bind(
	root: string,
	port: MockOverleafPort,
	projectId = firstProject,
	localRoot = "project",
): Promise<{ readonly preview: Row; readonly applied: Row }> {
	const preview = checked(
		await inRoot(root, () =>
			previewBind({
				projectRoot: root,
				config,
				port,
				clock,
				projectId,
				localRoot,
			}),
		),
	) as unknown as Row;
	const applied = checked(
		await applyInRoot(root, () =>
			applyBind({
				projectRoot: root,
				config,
				port,
				clock,
				projectId,
				localRoot,
				confirm: {
					previewDigest: preview.previewDigest as string,
					baseStateHash: preview.baseStateHash as string | null,
				},
			}),
		),
	) as unknown as Row;
	await confirmSharedFiles(root, port);
	return { preview, applied };
}
async function confirmSharedFiles(root: string, port: MockOverleafPort) {
	const base = { projectRoot: root, config, port, clock };
	const pre = checked(await inRoot(root, () => previewPull(base)));
	assert.ok(pre.changed);
	const result = await applyInRoot(root, () =>
		applyPull({ ...base, confirm: { previewDigest: pre.previewDigest, baseStateHash: pre.baseStateHash } }),
	);
	assert.equal(result.outcome, "committed");
	assert.partialDeepStrictEqual(checked(result) as Row, { readback: { verified: true }, pull: { written: [] } });
}

function latestBackup(root: string, localRoot = "project"): { dir: string; manifest: Row } {
	const backupRoot = join(root, ...localRoot.split("/"), "backup");
	const names = readdirSync(backupRoot)
		.filter((name) => name.startsWith("overleaf-"))
		.sort();
	assert.ok(names.length > 0, "expected an overleaf backup directory");
	const dir = join(backupRoot, names[names.length - 1]!);
	const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Row;
	return { dir, manifest };
}

test("overleaf bind/status/unbind stay local, store no credentials, and preserve both sides", async () => {
	const root = makeRoot();
	try {
		writeFileSync(join(root, "project", "main.tex"), "v1");
		const port = new MockOverleafPort(firstProject);
		port.setRemote(firstProject, "main.tex", "v1");
		const invalidations: Row[] = [];
		const preview = checked(
			await inRoot(root, () =>
				previewBind({
					projectRoot: root,
					config,
					port,
					clock,
					projectId: firstProject,
					localRoot: "project",
					invalidateGrant: (event) => {
						invalidations.push(event as unknown as Row);
					},
				}),
			),
		);
		assert.equal(preview.changed, true);
		assert.equal(port.pushCalls, 0);
		const applied = checked(
			await applyInRoot(root, () =>
				applyBind({
					projectRoot: root,
					config,
					port,
					clock,
					projectId: firstProject,
					localRoot: "project",
					confirm: {
						previewDigest: preview.previewDigest as string,
						baseStateHash: preview.baseStateHash as string | null,
					},
					invalidateGrant: (event) => {
						invalidations.push(event as unknown as Row);
					},
				}),
			),
		) as Row;
		assert.equal(applied.changed, true);
		assert.deepEqual(
			invalidations.map((event) => event.reason),
			["bind"],
		);
		const bindingPath = join(root, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"));
		assert.equal(existsSync(bindingPath), true);
		const binding = bindingJson(root);
		assert.equal(binding.projectId, firstProject);
		assert.equal(binding.localRoot, "project");
		assert.deepEqual(binding.baseline, { files: {} });
		assert.equal(port.fetchCalls, 0);
		assert.equal(applied.remoteVerified, false);
		assert.equal(JSON.stringify(binding).match(/cookie|token|password|passwd|secret|private_key/i), null);

		const fetchBeforeStatus = port.fetchCalls;
		const status = checked(await inRoot(root, () => overleafStatus({ projectRoot: root, config, port, clock })));
		assert.equal(status.bound, true);
		assert.equal(status.enabled, true);
		assert.equal(status.portAvailable, true);
		assert.equal(status.localRoot, "project");
		assert.match(String(status.baselineHash), /^sha256:[0-9a-f]{64}$/);
		assert.deepEqual((status.baseline as Row).files, {});
		assert.equal(status.capabilities.diff, true);
		assert.equal(status.remote.status, "not_checked");
		assert.equal(port.fetchCalls, fetchBeforeStatus, "status must be local-only and never fetch remote");

		const unavailable = checked(await inRoot(root, () => overleafStatus({ projectRoot: root, clock })));
		assert.equal(unavailable.enabled, true);
		assert.equal(unavailable.portAvailable, false);
		assert.equal(unavailable.capabilities.diff, false);
		assert.equal(unavailable.remote.available, false);
		assert.equal(unavailable.remote.status, "unavailable");

		await confirmSharedFiles(root, port);
		const verified = bindingJson(root).baseline as Row;
		assert.equal(verified.revision, "rev-1");
		assert.deepEqual(verified.files, { "main.tex": sha("v1") });
		const unbindPreview = checked(
			await inRoot(root, () =>
				previewUnbind({
					projectRoot: root,
					projectId: firstProject,
					invalidateGrant: (event) => {
						invalidations.push(event as unknown as Row);
					},
				}),
			),
		);
		assert.equal(unbindPreview.changed, true);
		const fetchBeforeUnbind = port.fetchCalls;
		const unbindApplied = checked(
			await applyInRoot(root, () =>
				applyUnbind({
					projectRoot: root,
					projectId: firstProject,
					clock,
					confirm: {
						previewDigest: unbindPreview.previewDigest as string,
						baseStateHash: unbindPreview.baseStateHash as string | null,
					},
					invalidateGrant: (event) => {
						invalidations.push(event as unknown as Row);
					},
				}),
			),
		) as Row;
		assert.equal(unbindApplied.changed, true);
		assert.equal(existsSync(bindingPath), false);
		assert.equal(readFileSync(join(root, "project", "main.tex"), "utf8"), "v1");
		assert.equal(port.remoteBytes(firstProject, "main.tex")?.toString("utf8"), "v1");
		assert.equal(port.fetchCalls, fetchBeforeUnbind, "unbind must not call remote");
		assert.equal(port.pushCalls, 0);
		assert.deepEqual(
			invalidations.map((event) => event.reason),
			["bind", "unbind"],
		);
		const afterStatus = checked(await inRoot(root, () => overleafStatus({ projectRoot: root, config, port })));
		assert.equal(afterStatus.bound, false);
	} finally {
		await cleanup(root);
	}
});

test("overleaf computeDiff classifies all per-file states without side effects", () => {
	const h = (tag: string) => `sha256:${tag.padEnd(64, "0")}`;
	const local = [
		{ path: "same.tex", sha256: h("a") },
		{ path: "local_only.tex", sha256: h("b") },
		{ path: "local_changed.tex", sha256: h("c2") },
		{ path: "remote_changed.tex", sha256: h("d1") },
		{ path: "both.tex", sha256: h("e2") },
		{ path: "missing.tex", sha256: h("f2") },
		{ path: "ignored.aux", sha256: h("g2") },
	];
	const remote = [
		{ path: "same.tex", sha256: h("a") },
		{ path: "remote_only.tex", sha256: h("r") },
		{ path: "local_changed.tex", sha256: h("c1") },
		{ path: "remote_changed.tex", sha256: h("d2") },
		{ path: "both.tex", sha256: h("e3") },
		{ path: "missing.tex", sha256: h("f3") },
		{ path: "ignored.aux", sha256: h("g1") },
	];
	const baseline = {
		files: {
			"same.tex": h("a"),
			"local_changed.tex": h("c1"),
			"remote_changed.tex": h("d1"),
			"both.tex": h("e1"),
		},
	};
	const diff = computeDiff(local, remote, baseline, { ignored: ["ignored.aux"] });
	const stateOf = (path: string) => diff.entries.find((entry) => entry.path === path)?.state;
	assert.equal(stateOf("same.tex"), "same");
	assert.equal(stateOf("local_only.tex"), "local_only");
	assert.equal(stateOf("remote_only.tex"), "remote_only");
	assert.equal(stateOf("local_changed.tex"), "local_changed");
	assert.equal(stateOf("remote_changed.tex"), "remote_changed");
	assert.equal(stateOf("both.tex"), "both_changed_conflict");
	assert.equal(stateOf("missing.tex"), "missing_baseline_conflict");
	assert.equal(stateOf("ignored.aux"), "ignored");
	assert.deepEqual([...diff.byState.local_only], ["local_only.tex"]);
	assert.deepEqual([...diff.byState.remote_only], ["remote_only.tex"]);
	assert.deepEqual(
		diff.conflicts.map((entry) => entry.path),
		["both.tex", "missing.tex"],
	);
	assert.equal(diff.hasConflicts, true);
	const ignoredFree = computeDiff(local, remote, baseline);
	assert.equal(ignoredFree.entries.find((entry) => entry.path === "ignored.aux")?.state, "missing_baseline_conflict");
});

test("overleaf rebind requires explicit opt-in, replaces baseline, invalidates grant, and needs no remote write", async () => {
	const root = makeRoot();
	try {
		writeFileSync(join(root, "project", "main.tex"), "v1");
		const port = new MockOverleafPort(firstProject);
		port.projects.set(secondProject, { files: new Map(), revision: 0 });
		port.setRemote(firstProject, "main.tex", "v1");
		await bind(root, port, firstProject, "project");
		writeFileSync(join(root, "project", "main.tex"), "v2-local");
		port.setRemote(secondProject, "main.tex", "v2-local");

		const differentTarget = await inRoot(root, () =>
			previewBind({ projectRoot: root, config, port, clock, projectId: secondProject }),
		);
		assert.equal(failed(differentTarget, /already bound|different/i).code, "CONFLICT");
		assert.equal(((bindingJson(root).baseline as Row).files as Row)["main.tex"], sha("v1"));

		const events: Row[] = [];
		const preview = checked(
			await inRoot(root, () =>
				previewBind({
					projectRoot: root,
					config,
					port,
					clock,
					projectId: secondProject,
					rebind: true,
					invalidateGrant: (event) => {
						events.push(event as unknown as Row);
					},
				}),
			),
		);
		assert.equal(preview.changed, true);
		const pushCallsBefore = port.pushCalls;
		const applied = checked(
			await applyInRoot(root, () =>
				applyBind({
					projectRoot: root,
					config,
					port,
					clock,
					projectId: secondProject,
					rebind: true,
					confirm: {
						previewDigest: preview.previewDigest as string,
						baseStateHash: preview.baseStateHash as string | null,
					},
					invalidateGrant: (event) => {
						events.push(event as unknown as Row);
					},
				}),
			),
		) as Row;
		assert.equal(applied.changed, true);
		assert.equal(port.pushCalls, pushCallsBefore, "rebind must not push anything");
		const binding = bindingJson(root);
		assert.equal(binding.projectId, secondProject);
		assert.deepEqual(binding.baseline, { files: {} });
		await confirmSharedFiles(root, port);
		assert.equal(((bindingJson(root).baseline as Row).files as Row)["main.tex"], sha("v2-local"));
		assert.equal(events.length, 1);
		assert.equal(events[0]!.reason, "rebind");
		assert.equal(events[0]!.previousProjectId, firstProject);
		assert.equal(events[0]!.projectId, secondProject);
		assert.equal(readFileSync(join(root, "project", "main.tex"), "utf8"), "v2-local");
	} finally {
		await cleanup(root);
	}
});

test("overleaf binding symlink is rejected fail-closed", async () => {
	const root = makeRoot();
	try {
		const bindingPath = join(root, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"));
		mkdirSync(dirname(bindingPath), { recursive: true });
		const realTarget = join(root, "state", ".workflow", "connectors", "real-binding.json");
		writeFileSync(
			realTarget,
			formatJson({
				schemaVersion: "pg-overleaf-binding-1",
				projectId: firstProject,
				localRoot: "project",
				baselineHash: sha("v1"),
				boundAt: "2026-01-01T00:00:00.000Z",
			}),
		);
		symlinkSync(realTarget, bindingPath);
		const status = await inRoot(root, () => overleafStatus({ projectRoot: root, config }));
		assert.equal(failed(status).code, "PATH_DENIED");
		const unbind = await inRoot(root, () => previewUnbind({ projectRoot: root }));
		assert.equal(failed(unbind).code, "PATH_DENIED");
		assert.equal(lstatSync(bindingPath).isSymbolicLink(), true);
	} finally {
		await cleanup(root);
	}
});

test("overleaf push is incremental: backs up local, pushes once, verifies readback, updates baseline, and skips no-op", async () => {
	const root = makeRoot();
	try {
		writeFileSync(join(root, "project", "main.tex"), "v1");
		writeFileSync(join(root, "project", ".olignore"), ["# ignore drafts", "draft/"].join("\n"));
		mkdirSync(join(root, "project", "draft"), { recursive: true });
		writeFileSync(join(root, "project", "draft", "secret.tex"), "ignored");
		writeFileSync(join(root, "project", "main.aux"), "aux");
		writeFileSync(join(root, "project", "build.log"), "log");
		mkdirSync(join(root, "project", "build"), { recursive: true });
		writeFileSync(join(root, "project", "build", "out.txt"), "build");
		const port = new MockOverleafPort(firstProject);
		port.setRemote(firstProject, "main.tex", "v1");
		const { applied: bindApplied } = await bind(root, port);
		assert.equal(bindApplied.changed, true);
		assert.equal(port.pushCalls, 0);
		writeFileSync(join(root, "project", "main.tex"), "v2-local");

		const preview = checked(await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock })));
		assert.equal(preview.changed, true);
		assert.deepEqual(preview.targetFiles, ["main.tex"]);
		assert.equal(port.pushCalls, 0);
		const diffEntries = (preview.diff as unknown as Row).entries as Row[];
		assert.equal(diffEntries.find((entry) => entry.path === "main.tex")?.state, "local_changed");

		const applied = checked(
			await applyInRoot(root, () =>
				applyPush({
					projectRoot: root,
					config,
					port,
					clock,
					confirm: {
						previewDigest: preview.previewDigest as string,
						baseStateHash: preview.baseStateHash as string | null,
					},
				}),
			),
		) as Row;
		assert.equal(applied.changed, true);
		assert.equal(port.pushCalls, 1);
		const push = port.lastPush!;
		assert.equal(push.baseRevision, "rev-1");
		assert.deepEqual(
			push.files.map((file) => file.path),
			["main.tex"],
		);
		assert.equal(push.files[0]!.encoding, "utf8");
		assert.equal(push.files[0]!.content, "v2-local");
		assert.equal(push.files[0]!.sha256, sha("v2-local"));
		assert.equal(port.remoteBytes(firstProject, "main.tex")?.toString("utf8"), "v2-local");
		assert.equal(port.remoteBytes(firstProject, "main.aux"), undefined);
		assert.equal(port.remoteBytes(firstProject, "draft/secret.tex"), undefined);
		assert.equal(port.remoteBytes(firstProject, "build/out.txt"), undefined);

		const backup = latestBackup(root);
		assert.equal(backup.manifest.operation, "push");
		assert.equal(backup.manifest.schemaVersion, "pg-overleaf-backup-1");
		const manifestFiles = backup.manifest.files as Row[];
		assert.deepEqual(
			manifestFiles.map((file) => file.path),
			["main.tex"],
		);
		assert.equal(manifestFiles[0]!.sha256, sha("v2-local"));
		assert.equal(readFileSync(join(backup.dir, "main.tex"), "utf8"), "v2-local");
		const priorRemote = backup.manifest.priorRemote as Row[];
		assert.equal(priorRemote.length, 1);
		assert.equal(priorRemote[0]!.path, "main.tex");
		assert.equal(priorRemote[0]!.sha256, sha("v1"));
		assert.equal(priorRemote[0]!.state, "overwritten_remote");
		assert.equal(readFileSync(join(backup.dir, String(priorRemote[0]!.backupPath)), "utf8"), "v1");
		const binding = bindingJson(root);
		const baselineFiles = (binding.baseline as Row).files as Row;
		assert.equal(baselineFiles["main.tex"], sha("v2-local"));
		assert.equal((binding.baseline as Row).revision, "rev-2");
		assert.equal(baselineFiles["main.aux"], undefined);

		const secondPreview = checked(await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock })));
		assert.equal(secondPreview.changed, false);
		assert.deepEqual(secondPreview.targetFiles, []);
		const secondApplied = checked(
			await applyInRoot(root, () =>
				applyPush({
					projectRoot: root,
					config,
					port,
					clock,
					confirm: {
						previewDigest: secondPreview.previewDigest as string,
						baseStateHash: secondPreview.baseStateHash as string | null,
					},
				}),
			),
		) as Row;
		assert.equal(secondApplied.changed, false);
		assert.equal(port.pushCalls, 1, "no-change push must not call pushFiles again");
	} finally {
		await cleanup(root);
	}
});

test("overleaf push protects collaborators: stale preview conflicts zero-write, unrelated remote additions survive, baseRevision race conflicts", async () => {
	const root = makeRoot();
	try {
		writeFileSync(join(root, "project", "main.tex"), "v1");
		const port = new MockOverleafPort(firstProject);
		port.setRemote(firstProject, "main.tex", "v1");
		await bind(root, port);
		writeFileSync(join(root, "project", "main.tex"), "v2-local");

		const preview = checked(await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock })));
		assert.equal(preview.changed, true);
		const baselineBefore = JSON.stringify((bindingJson(root).baseline as Row).files);
		// Collaborator edits the same remote file after preview.
		port.setRemote(firstProject, "main.tex", "team-v3");
		const conflict = await applyInRoot(root, () =>
			applyPush({
				projectRoot: root,
				config,
				port,
				clock,
				confirm: {
					previewDigest: preview.previewDigest as string,
					baseStateHash: preview.baseStateHash as string | null,
				},
			}),
		);
		const error = failed(conflict, /conflict/i);
		assert.equal(error.code, "CONFLICT");
		assert.equal(error.outcome, "not_committed");
		assert.equal(port.pushCalls, 0, "conflicting push must not call pushFiles");
		assert.equal(readFileSync(join(root, "project", "main.tex"), "utf8"), "v2-local");
		assert.equal(JSON.stringify((bindingJson(root).baseline as Row).files), baselineBefore);
		const conflictDetails = error.details as Row;
		const conflictList = conflictDetails.conflicts as Row[];
		const mainConflict = conflictList.find((entry) => entry.path === "main.tex");
		assert.ok(mainConflict);
		assert.equal(mainConflict.state, "both_changed_conflict");
		assert.notEqual(mainConflict.localSha256, mainConflict.remoteSha256);
		assert.ok(mainConflict.localSha256);
		assert.ok(mainConflict.remoteSha256);
	} finally {
		await cleanup(root);
	}

	const root2 = makeRoot();
	try {
		writeFileSync(join(root2, "project", "main.tex"), "v1");
		const port = new MockOverleafPort(firstProject);
		port.setRemote(firstProject, "main.tex", "v1");
		await bind(root2, port);
		port.setRemote(firstProject, "figures/coauthor.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
		writeFileSync(join(root2, "project", "main.tex"), "v2-local");
		const preview = checked(await inRoot(root2, () => previewPush({ projectRoot: root2, config, port, clock })));
		assert.equal(preview.changed, true);
		const diffEntries = (preview.diff as unknown as Row).entries as Row[];
		assert.equal(diffEntries.find((entry) => entry.path === "figures/coauthor.png")?.state, "remote_only");
		checked(
			await applyInRoot(root2, () =>
				applyPush({
					projectRoot: root2,
					config,
					port,
					clock,
					confirm: {
						previewDigest: preview.previewDigest as string,
						baseStateHash: preview.baseStateHash as string | null,
					},
				}),
			),
		);
		assert.equal(port.pushCalls, 1);
		assert.equal(port.remoteBytes(firstProject, "main.tex")?.toString("utf8"), "v2-local");
		assert.deepEqual(
			port.remoteBytes(firstProject, "figures/coauthor.png"),
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]),
		);
		const baselineAfter = (bindingJson(root2).baseline as Row).files as Row;
		assert.equal(baselineAfter["main.tex"], sha("v2-local"));
		assert.equal(baselineAfter["figures/coauthor.png"], undefined);
	} finally {
		await cleanup(root2);
	}

	const root3 = makeRoot();
	try {
		writeFileSync(join(root3, "project", "main.tex"), "v1");
		const port = new MockOverleafPort(firstProject);
		port.setRemote(firstProject, "main.tex", "v1");
		await bind(root3, port);
		writeFileSync(join(root3, "project", "main.tex"), "v2-local");
		const preview = checked(await inRoot(root3, () => previewPush({ projectRoot: root3, config, port, clock })));
		const baselineBefore = JSON.stringify((bindingJson(root3).baseline as Row).files);
		// Collaborator commits at the push boundary; host port rejects stale baseRevision.
		port.beforePush = () => {
			port.setRemote(firstProject, "main.tex", "race-v3");
		};
		const raced = await applyInRoot(root3, () =>
			applyPush({
				projectRoot: root3,
				config,
				port,
				clock,
				confirm: {
					previewDigest: preview.previewDigest as string,
					baseStateHash: preview.baseStateHash as string | null,
				},
			}),
		);
		const error = failed(raced, /baseRevision|conflict/i);
		assert.equal(error.code, "CONFLICT");
		assert.equal(error.outcome, "not_committed");
		assert.equal(JSON.stringify((bindingJson(root3).baseline as Row).files), baselineBefore);
		assert.equal(readFileSync(join(root3, "project", "main.tex"), "utf8"), "v2-local");
	} finally {
		await cleanup(root3);
	}
});

test("overleaf pull applies remote changes with backup, preserves local-only files, and conflicts on hand edits", async () => {
	const root = makeRoot();
	try {
		writeFileSync(join(root, "project", "main.tex"), "v1");
		writeFileSync(join(root, "project", "local-extra.tex"), "local-only");
		const port = new MockOverleafPort(firstProject);
		port.setRemote(firstProject, "main.tex", "v1");
		await bind(root, port);
		port.setRemote(firstProject, "main.tex", "remote-v2");
		port.setRemote(firstProject, "notes.tex", "remote-new");

		const preview = checked(await inRoot(root, () => previewPull({ projectRoot: root, config, port, clock })));
		assert.equal(preview.changed, true);
		assert.equal(preview.applyable, true);
		assert.deepEqual(preview.targetFiles, ["main.tex", "notes.tex"]);
		const applied = checked(
			await applyInRoot(root, () =>
				applyPull({
					projectRoot: root,
					config,
					port,
					clock,
					confirm: {
						previewDigest: preview.previewDigest as string,
						baseStateHash: preview.baseStateHash as string | null,
					},
				}),
			),
		) as Row;
		assert.equal(applied.changed, true);
		assert.equal(port.pushCalls, 0, "pull must never call pushFiles");
		assert.equal(readFileSync(join(root, "project", "main.tex"), "utf8"), "remote-v2");
		assert.equal(readFileSync(join(root, "project", "notes.tex"), "utf8"), "remote-new");
		assert.equal(readFileSync(join(root, "project", "local-extra.tex"), "utf8"), "local-only");
		const backup = latestBackup(root);
		assert.equal(backup.manifest.operation, "pull");
		const manifestFiles = backup.manifest.files as Row[];
		assert.equal(manifestFiles.find((file) => file.path === "main.tex")?.sha256, sha("v1"));
		assert.equal(readFileSync(join(backup.dir, "main.tex"), "utf8"), "v1");
		const baseline = (bindingJson(root).baseline as Row).files as Row;
		assert.equal(baseline["main.tex"], sha("remote-v2"));
		assert.equal(baseline["notes.tex"], sha("remote-new"));
		assert.equal(baseline["local-extra.tex"], undefined);

		// Local hand edit + remote change on the same file -> CONFLICT, local preserved,
		// remote conflict version saved for comparison in backup.
		writeFileSync(join(root, "project", "main.tex"), "local-hand-edit");
		port.setRemote(firstProject, "main.tex", "remote-conflict-v3");
		const conflictPreview = checked(
			await inRoot(root, () => previewPull({ projectRoot: root, config, port, clock })),
		);
		assert.equal(conflictPreview.changed, false);
		assert.equal(conflictPreview.applyable, false);
		const previewConflicts = conflictPreview.conflicts as unknown as Row[];
		assert.equal(previewConflicts.length, 1);
		assert.equal(previewConflicts[0]!.path, "main.tex");
		assert.equal(previewConflicts[0]!.state, "both_changed_conflict");
		const conflict = await applyInRoot(root, () =>
			applyPull({
				projectRoot: root,
				config,
				port,
				clock,
				confirm: {
					previewDigest: conflictPreview.previewDigest as string,
					baseStateHash: conflictPreview.baseStateHash as string | null,
				},
			}),
		);
		const error = failed(conflict, /conflict/i);
		assert.equal(error.code, "CONFLICT");
		assert.equal(error.outcome, "not_committed");
		assert.equal(readFileSync(join(root, "project", "main.tex"), "utf8"), "local-hand-edit");
		assert.equal((bindingJson(root).baseline as Row).files instanceof Object, true);
		assert.equal(
			((bindingJson(root).baseline as Row).files as Row)["main.tex"],
			sha("remote-v2"),
			"baseline must not change on conflict",
		);
		const conflictBackup = latestBackup(root);
		const remoteConflicts = conflictBackup.manifest.remoteConflicts as Row[];
		const remoteMain = remoteConflicts.find((entry) => entry.path === "main.tex");
		assert.ok(remoteMain);
		assert.equal(remoteMain.sha256, sha("remote-conflict-v3"));
		assert.equal(remoteMain.state, "both_changed_conflict");
		assert.equal(readFileSync(join(conflictBackup.dir, String(remoteMain.backupPath)), "utf8"), "remote-conflict-v3");
	} finally {
		await cleanup(root);
	}
});

test("overleaf binary PNG push/pull is lossless with base64 and byte sha256", async () => {
	const root = makeRoot();
	try {
		const png1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff]);
		const png2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xfe, 0x03]);
		const png3 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xaa, 0xbb, 0xcc]);
		writeFileSync(join(root, "project", "figures", "plot.png"), png1);
		const port = new MockOverleafPort(firstProject);
		port.setRemote(firstProject, "figures/plot.png", png1);
		await bind(root, port);
		writeFileSync(join(root, "project", "figures", "plot.png"), png2);
		const preview = checked(await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock })));
		assert.deepEqual(preview.targetFiles, ["figures/plot.png"]);
		checked(
			await applyInRoot(root, () =>
				applyPush({
					projectRoot: root,
					config,
					port,
					clock,
					confirm: {
						previewDigest: preview.previewDigest as string,
						baseStateHash: preview.baseStateHash as string | null,
					},
				}),
			),
		);
		assert.equal(port.pushCalls, 1);
		const pushed = port.lastPush!.files[0]!;
		assert.equal(pushed.encoding, "base64");
		assert.deepEqual(Buffer.from(pushed.content, "base64"), png2);
		assert.equal(pushed.sha256, sha(png2));
		assert.deepEqual(port.remoteBytes(firstProject, "figures/plot.png"), png2);
		assert.equal(((bindingJson(root).baseline as Row).files as Row)["figures/plot.png"], sha(png2));

		port.setRemote(firstProject, "figures/plot.png", png3);
		const pullPreview = checked(await inRoot(root, () => previewPull({ projectRoot: root, config, port, clock })));
		checked(
			await applyInRoot(root, () =>
				applyPull({
					projectRoot: root,
					config,
					port,
					clock,
					confirm: {
						previewDigest: pullPreview.previewDigest as string,
						baseStateHash: pullPreview.baseStateHash as string | null,
					},
				}),
			),
		);
		const localPng = readFileSync(join(root, "project", "figures", "plot.png"));
		assert.deepEqual(localPng, png3);
		assert.equal(sha(localPng), sha(png3));
		assert.equal(((bindingJson(root).baseline as Row).files as Row)["figures/plot.png"], sha(png3));
	} finally {
		await cleanup(root);
	}
});

test("overleaf localRoot accepts safe custom dirs and rejects escape, symlink, corrupt binding, and credentials", async () => {
	const root = makeRoot();
	try {
		mkdirSync(join(root, "manuscript", "figures"), { recursive: true });
		writeFileSync(join(root, "manuscript", "main.tex"), "custom");
		const port = new MockOverleafPort(customProject);
		port.setRemote(customProject, "main.tex", "custom");
		const customBind = await bind(root, port, customProject, "manuscript");
		assert.equal(customBind.applied.localRoot, "manuscript");
		assert.equal(bindingJson(root).localRoot, "manuscript");
		writeFileSync(join(root, "manuscript", "main.tex"), "custom-v2");
		const pushPreview = checked(
			await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock, projectId: customProject })),
		);
		assert.deepEqual(pushPreview.targetFiles, ["main.tex"]);
		checked(
			await applyInRoot(root, () =>
				applyPush({
					projectRoot: root,
					config,
					port,
					clock,
					projectId: customProject,
					confirm: {
						previewDigest: pushPreview.previewDigest as string,
						baseStateHash: pushPreview.baseStateHash as string | null,
					},
				}),
			),
		);
		const customBackup = latestBackup(root, "manuscript");
		assert.equal(customBackup.manifest.localRoot, "manuscript");

		// Unbind before negative binding tests.
		const unbindPreview = checked(await inRoot(root, () => previewUnbind({ projectRoot: root })));
		checked(
			await applyInRoot(root, () =>
				applyUnbind({
					projectRoot: root,
					clock,
					confirm: {
						previewDigest: unbindPreview.previewDigest as string,
						baseStateHash: unbindPreview.baseStateHash as string | null,
					},
				}),
			),
		);

		const bindingPath = join(root, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"));
		for (const badLocalRoot of ["../outside", "/tmp/absolute", ".hidden", "a/../b", "state"]) {
			const bad = await inRoot(root, () =>
				previewBind({ projectRoot: root, config, port, clock, projectId: customProject, localRoot: badLocalRoot }),
			);
			const error = failed(bad, /localRoot|path/i);
			assert.ok(["PATH_DENIED", "SCHEMA_INVALID"].includes(error.code));
			assert.equal(existsSync(bindingPath), false);
		}

		symlinkSync(join(root, "project"), join(root, "linked"));
		// Remove manuscript-main symlink path conflict: create symlink target as root/project.
		const symlinkBind = await inRoot(root, () =>
			previewBind({ projectRoot: root, config, port, clock, projectId: customProject, localRoot: "linked" }),
		);
		assert.equal(failed(symlinkBind).code, "PATH_DENIED");
		assert.equal(existsSync(bindingPath), false);

		// Symlink inside localRoot is rejected fail-closed.
		writeFileSync(join(root, "project", "main.tex"), "ok");
		symlinkSync(join(root, "project", "main.tex"), join(root, "project", "link.tex"));
		const innerSymlink = await inRoot(root, () =>
			previewBind({ projectRoot: root, config, port, clock, projectId: customProject, localRoot: "project" }),
		);
		assert.equal(failed(innerSymlink).code, "PATH_DENIED");

		// Corrupt binding JSON fails closed and never writes.
		const connectorsDir = join(root, "state", ".workflow", "connectors");
		mkdirSync(connectorsDir, { recursive: true });
		writeFileSync(bindingPath, "{corrupt json");
		const corrupt = await inRoot(root, () => overleafStatus({ projectRoot: root, config, port }));
		assert.equal(failed(corrupt).code, "STATE_CORRUPT");

		// Binding with credential field is rejected.
		writeFileSync(
			bindingPath,
			formatJson({
				schemaVersion: "pg-overleaf-binding-1",
				projectId: customProject,
				localRoot: "project",
				baselineHash: sha("ok"),
				boundAt: "2026-01-01T00:00:00.000Z",
				cookie: "secret-sentinel",
			}),
		);
		const credential = await inRoot(root, () => overleafStatus({ projectRoot: root, config, port }));
		assert.equal(failed(credential).code, "SCHEMA_INVALID");

		// Binding pointing at a symlink localRoot is rejected even on status.
		writeFileSync(
			bindingPath,
			formatJson({
				schemaVersion: "pg-overleaf-binding-1",
				projectId: customProject,
				localRoot: "linked",
				baselineHash: sha("ok"),
				boundAt: "2026-01-01T00:00:00.000Z",
			}),
		);
		const symlinkStatus = await inRoot(root, () => overleafStatus({ projectRoot: root, config, port }));
		assert.equal(failed(symlinkStatus).code, "PATH_DENIED");
	} finally {
		await cleanup(root);
	}
});

test("overleaf legacy baselineHash binding remains readable and derives default project single-file baseline", async () => {
	const root = makeRoot();
	try {
		writeFileSync(join(root, "project", "main.tex"), "legacy-v1");
		const port = new MockOverleafPort(legacyProject);
		port.setRemote(legacyProject, "main.tex", "legacy-v1");
		const oldHash = sha("legacy-v1");
		const bindingPath = join(root, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"));
		mkdirSync(dirname(bindingPath), { recursive: true });
		writeFileSync(
			bindingPath,
			formatJson({
				schemaVersion: "pg-overleaf-binding-1",
				projectId: legacyProject,
				localRoot: "project",
				baselineHash: oldHash,
				boundAt: "2026-01-01T00:00:00.000Z",
			}),
		);
		const status = checked(await inRoot(root, () => overleafStatus({ projectRoot: root, config, port })));
		assert.equal(status.bound, true);
		assert.equal(status.baselineHash, oldHash);
		assert.deepEqual((status.baseline as Row).files, { "main.tex": oldHash });

		writeFileSync(join(root, "project", "main.tex"), "legacy-v2");
		const preview = checked(
			await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock, projectId: legacyProject })),
		);
		assert.equal(preview.changed, true);
		assert.deepEqual(preview.targetFiles, ["main.tex"]);
		checked(
			await applyInRoot(root, () =>
				applyPush({
					projectRoot: root,
					config,
					port,
					clock,
					projectId: legacyProject,
					confirm: {
						previewDigest: preview.previewDigest as string,
						baseStateHash: preview.baseStateHash as string | null,
					},
				}),
			),
		);
		const binding = bindingJson(root);
		assert.equal(binding.baselineHash, undefined);
		assert.equal(((binding.baseline as Row).files as Row)["main.tex"], sha("legacy-v2"));
		assert.equal(port.remoteBytes(legacyProject, "main.tex")?.toString("utf8"), "legacy-v2");
	} finally {
		await cleanup(root);
	}
});

test("overleaf push/pull port failures return outcome unknown, do not auto-retry, and never update baseline", async () => {
	const root = makeRoot();
	try {
		writeFileSync(join(root, "project", "main.tex"), "v1");
		const port = new MockOverleafPort(firstProject);
		port.setRemote(firstProject, "main.tex", "v1");
		await bind(root, port);
		writeFileSync(join(root, "project", "main.tex"), "v2-local");
		const pushPreview = checked(await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock })));
		const baselineBefore = JSON.stringify(bindingJson(root).baseline as Row);
		port.failPush = failResult({
			code: "IO_FAILED",
			message: "mock offline push failure PRIVATE",
			details: { reason: "network_error", body: "PRIVATE" },
		});
		const pushFailure = await applyInRoot(root, () =>
			applyPush({
				projectRoot: root,
				config,
				port,
				clock,
				confirm: {
					previewDigest: pushPreview.previewDigest as string,
					baseStateHash: pushPreview.baseStateHash as string | null,
				},
			}),
		);
		const pushError = failed(pushFailure, /offline|push/i);
		assert.equal(pushError.outcome, "unknown");
		assert.equal(pushError.details?.reason, "network_error");
		assert.doesNotMatch(JSON.stringify(pushError), /PRIVATE/);
		assert.equal(port.pushCalls, 1, "push failure must not be retried");
		assert.equal(JSON.stringify(bindingJson(root).baseline as Row), baselineBefore);
		assert.equal(readFileSync(join(root, "project", "main.tex"), "utf8"), "v2-local");
		assert.equal(port.remoteBytes(firstProject, "main.tex")?.toString("utf8"), "v1");
		assert.equal(existsSync(join(root, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"))), true);

		// Pull apply failure at port fetch: outcome unknown, no local write, no baseline update.
		const root2 = makeRoot();
		try {
			writeFileSync(join(root2, "project", "main.tex"), "v1");
			const port2 = new MockOverleafPort(firstProject);
			port2.setRemote(firstProject, "main.tex", "v1");
			await bind(root2, port2);
			port2.setRemote(firstProject, "main.tex", "remote-v2");
			const pullPreview = checked(
				await inRoot(root2, () => previewPull({ projectRoot: root2, config, port: port2, clock })),
			);
			const fetchBefore = port2.fetchCalls;
			const baselineBefore2 = JSON.stringify(bindingJson(root2).baseline as Row);
			port2.failNextFetch = failResult<OverleafRemoteSnapshot>({
				code: "IO_FAILED",
				message: "mock offline pull fetch",
				details: { reason: "network_error" },
			});
			const pullFailure = await applyInRoot(root2, () =>
				applyPull({
					projectRoot: root2,
					config,
					port: port2,
					clock,
					confirm: {
						previewDigest: pullPreview.previewDigest as string,
						baseStateHash: pullPreview.baseStateHash as string | null,
					},
				}),
			);
			const pullError = failed(pullFailure, /network/i);
			assert.equal(pullError.outcome, "unknown");
			assert.equal(port2.fetchCalls, fetchBefore + 1, "pull failure must not retry");
			assert.equal(readFileSync(join(root2, "project", "main.tex"), "utf8"), "v1");
			assert.equal(JSON.stringify(bindingJson(root2).baseline as Row), baselineBefore2);

			port2.disabled = true;
			const disabled = await inRoot(root2, () => previewPull({ projectRoot: root2, config, port: port2, clock }));
			assert.equal(failed(disabled).code, "DISABLED");
			assert.equal(readFileSync(join(root2, "project", "main.tex"), "utf8"), "v1");
		} finally {
			await cleanup(root2);
		}
	} finally {
		await cleanup(root);
	}
});

test("overleaf push ignores no-change local files and .olignore patterns are excluded from scope", async () => {
	const root = makeRoot();
	try {
		writeFileSync(join(root, "project", "main.tex"), "v1");
		writeFileSync(join(root, "project", ".olignore"), "archive/\nprivate/*.tex\n");
		writeFileSync(join(root, "project", "main.aux"), "aux");
		mkdirSync(join(root, "project", "archive"), { recursive: true });
		writeFileSync(join(root, "project", "archive", "old.tex"), "old");
		mkdirSync(join(root, "project", "private"), { recursive: true });
		writeFileSync(join(root, "project", "private", "draft.tex"), "draft");
		writeFileSync(join(root, "project", "keep.tex"), "keep");
		const port = new MockOverleafPort(firstProject);
		port.setRemote(firstProject, "main.tex", "v1");
		port.setRemote(firstProject, "keep.tex", "keep");
		await bind(root, port);
		assert.equal(bindingJson(root).localRoot, "project");
		const baseline = (bindingJson(root).baseline as Row).files as Row;
		assert.deepEqual(Object.keys(baseline).sort(), ["keep.tex", "main.tex"]);
		const preview = checked(await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock })));
		assert.equal(preview.changed, false);
		const ignoredEntries = ((preview.diff as unknown as Row).entries as Row[]).filter(
			(entry) => entry.state === "ignored",
		);
		assert.ok(ignoredEntries.some((entry) => entry.path === "main.aux"));
		assert.ok(ignoredEntries.some((entry) => entry.path === "private/draft.tex"));
		assert.ok(ignoredEntries.some((entry) => entry.path === ".olignore"));
		const noOp = checked(
			await applyInRoot(root, () =>
				applyPush({
					projectRoot: root,
					config,
					port,
					clock,
					confirm: {
						previewDigest: preview.previewDigest as string,
						baseStateHash: preview.baseStateHash as string | null,
					},
				}),
			),
		) as Row;
		assert.equal(noOp.changed, false);
		assert.equal(port.pushCalls, 0);
		const bindingStat = lstatSync(join(root, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/")));
		assert.equal(bindingStat.isFile(), true);
	} finally {
		await cleanup(root);
	}
});

test("overleaf bind rejects credential/userinfo/percent-encoded secret labels and endpoints with zero writes", async () => {
	const root = makeRoot();
	try {
		writeFileSync(join(root, "project", "main.tex"), "v1");
		const port = new MockOverleafPort(firstProject);
		const bindingPath = join(root, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"));
		const badLabels = [
			"Authorization Bearer sk-LEAKSECRET123",
			"access_token=sk-LEAKSECRET123",
			"client_secret=abc123",
			"https://user:pass@example.org",
			"label%20secret%3Dabc",
		];
		for (const label of badLabels) {
			const result = await inRoot(root, () =>
				previewBind({
					projectRoot: root,
					config,
					port,
					clock,
					projectId: firstProject,
					label,
				}),
			);
			assert.equal(failed(result, /label/i).code, "INVALID_INPUT", label);
		}
		const badEndpoints = [
			"https://user:pass@overleaf.example.com/project",
			"https://example.org/paper?file=/home/user/project/main.tex&token=sk-LEAKSECRET123",
			"https://example.org/paper?token=sk-LEAKSECRET123",
			"https://example.org/paper#fragment",
			"https://example.org/paper%3Ffile%3D%2Fhome%2Fuser%2Fmain.tex",
			"token%3Dsk-LEAKSECRET123",
			"user:pass@overleaf.example.com",
		];
		for (const endpoint of badEndpoints) {
			const result = await inRoot(root, () =>
				previewBind({
					projectRoot: root,
					config,
					port,
					clock,
					projectId: firstProject,
					payload: { endpoint },
				}),
			);
			assert.equal(failed(result, /endpoint/i).code, "INVALID_INPUT", endpoint);
		}
		assert.equal(existsSync(bindingPath), false, "rejected bind fields must not write binding");
		assert.equal(port.fetchCalls, 0, "rejected bind fields must not fetch remote");
		assert.equal(port.pushCalls, 0);

		// A crafted existing binding label is rejected on read as well.
		mkdirSync(dirname(bindingPath), { recursive: true });
		writeFileSync(
			bindingPath,
			formatJson({
				schemaVersion: "pg-overleaf-binding-1",
				projectId: firstProject,
				label: "access_token=sk-LEAKSECRET123",
				localRoot: "project",
				baselineHash: sha("v1"),
				boundAt: "2026-01-01T00:00:00.000Z",
			}),
		);
		const corruptLabel = await inRoot(root, () => overleafStatus({ projectRoot: root, config, port }));
		assert.equal(failed(corruptLabel, /label/i).code, "SCHEMA_INVALID");

		// Even a syntactically valid old endpoint cannot select the remote project.
		writeFileSync(
			bindingPath,
			formatJson({
				schemaVersion: "pg-overleaf-binding-1",
				projectId: firstProject,
				label: "Safe Paper Label",
				endpoint: "https://overleaf.example.com/project",
				localRoot: "project",
				baselineHash: sha("v1"),
				boundAt: "2026-01-01T00:00:00.000Z",
			}),
		);
		const safeStatus = await inRoot(root, () => overleafStatus({ projectRoot: root, config, port }));
		assert.equal(checked(safeStatus).reasonCode, "legacy_binding");
		assert.doesNotMatch(JSON.stringify(safeStatus), /example\.com/);
		assert.equal(port.fetchCalls, 0);
	} finally {
		await cleanup(root);
	}
});

test("overleaf grant invalidation callback failure aborts bind/unbind without success or binding corruption", async () => {
	const root = makeRoot();
	try {
		writeFileSync(join(root, "project", "main.tex"), "v1");
		const port = new MockOverleafPort(firstProject);
		port.setRemote(firstProject, "main.tex", "v1");
		const preview = checked(
			await inRoot(root, () =>
				previewBind({ projectRoot: root, config, port, clock, projectId: firstProject, localRoot: "project" }),
			),
		);
		const bindingPath = join(root, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"));
		const bindFailed = await applyInRoot(root, () =>
			applyBind({
				projectRoot: root,
				config,
				port,
				clock,
				projectId: firstProject,
				localRoot: "project",
				confirm: {
					previewDigest: preview.previewDigest as string,
					baseStateHash: preview.baseStateHash as string | null,
				},
				invalidateGrant: () => {
					throw new Error("grant store unavailable");
				},
			}),
		);
		const bindError = failed(bindFailed, /grant invalidation failed/i);
		assert.equal(bindError.code, "IO_FAILED");
		assert.equal(bindError.outcome, "not_committed");
		assert.equal(bindError.details?.grantInvalidated, false);
		assert.equal(bindError.details?.bindingUnchanged, true);
		assert.equal(existsSync(bindingPath), false, "failed grant invalidation must not write binding");
		assert.equal(readFileSync(join(root, "project", "main.tex"), "utf8"), "v1");
		assert.equal(port.pushCalls, 0);

		// Establish a valid binding, then fail unbind invalidation: binding must remain intact.
		await bind(root, port);
		const bindingBefore = readFileSync(bindingPath, "utf8");
		const unbindPreview = checked(
			await inRoot(root, () =>
				previewUnbind({
					projectRoot: root,
					projectId: firstProject,
					invalidateGrant: () => {
						throw new Error("grant revoke failed");
					},
				}),
			),
		);
		const unbindFailed = await applyInRoot(root, () =>
			applyUnbind({
				projectRoot: root,
				projectId: firstProject,
				clock,
				confirm: {
					previewDigest: unbindPreview.previewDigest as string,
					baseStateHash: unbindPreview.baseStateHash as string | null,
				},
				invalidateGrant: () => {
					throw new Error("grant revoke failed");
				},
			}),
		);
		const unbindError = failed(unbindFailed, /grant invalidation failed/i);
		assert.equal(unbindError.code, "IO_FAILED");
		assert.equal(unbindError.outcome, "not_committed");
		assert.equal(unbindError.details?.grantInvalidated, false);
		assert.equal(unbindError.details?.bindingPreserved, true);
		assert.equal(readFileSync(bindingPath, "utf8"), bindingBefore);
		assert.equal(bindingJson(root).projectId, firstProject);
		const status = await inRoot(root, () => overleafStatus({ projectRoot: root, config, port }));
		assert.equal(checked(status).bound, true);
	} finally {
		await cleanup(root);
	}
});

test("overleaf same-target local bind does not invalidate the session grant", async () => {
	const root = makeRoot();
	try {
		writeFileSync(join(root, "project", "main.tex"), "v1");
		const port = new MockOverleafPort(firstProject);
		port.setRemote(firstProject, "main.tex", "v1");
		await bind(root, port);
		// An unchanged local binding cannot attest a new remote baseline.
		writeFileSync(join(root, "project", "main.tex"), "v2");
		port.setRemote(firstProject, "main.tex", "v2");
		const events: Row[] = [];
		const preview = checked(
			await inRoot(root, () =>
				previewBind({
					projectRoot: root,
					config,
					port,
					clock,
					projectId: firstProject,
					localRoot: "project",
					invalidateGrant: (event) => {
						events.push(event as unknown as Row);
					},
				}),
			),
		);
		assert.equal(preview.changed, false);
		const applied = checked(
			await applyInRoot(root, () =>
				applyBind({
					projectRoot: root,
					config,
					port,
					clock,
					projectId: firstProject,
					localRoot: "project",
					confirm: {
						previewDigest: preview.previewDigest as string,
						baseStateHash: preview.baseStateHash as string | null,
					},
					invalidateGrant: (event) => {
						events.push(event as unknown as Row);
					},
				}),
			),
		) as Row;
		assert.equal(applied.changed, false);
		assert.notEqual(applied.grantInvalidated, true);
		assert.equal(events.length, 0, "baseline refresh on same target must not invalidate old grant");
		assert.equal(((bindingJson(root).baseline as Row).files as Row)["main.tex"], sha("v1"));
		await confirmSharedFiles(root, port);
		assert.equal(((bindingJson(root).baseline as Row).files as Row)["main.tex"], sha("v2"));
	} finally {
		await cleanup(root);
	}
});

test("Overleaf project identity and authorization failures never fall back to labels or expose host messages", async () => {
	const root = makeRoot();
	try {
		const port = new MockOverleafPort(firstProject);
		const base = { projectRoot: root, port, clock };
		assert.equal(
			failed(await inRoot(root, () => previewBind({ ...base, projectId: "paper-name" }))).code,
			"INVALID_INPUT",
		);
		const pre = checked(
			await inRoot(root, () => previewBind({ projectRoot: root, clock, projectId: firstProject.toUpperCase() })),
		);
		checked(
			await applyInRoot(root, () =>
				applyBind({
					projectRoot: root,
					clock,
					projectId: firstProject,
					confirm: { previewDigest: pre.previewDigest },
				}),
			),
		);
		assert.equal(bindingJson(root).projectId, firstProject);
		for (const state of ["missing", "expired"] as const) {
			port.authStatus = state;
			assert.equal(failed(await inRoot(root, () => previewDiff(base))).details?.reason, "auth_" + state);
		}
		assert.equal(port.fetchCalls, 0);
		port.authStatus = "unverified";
		port.failNextFetch = failResult({
			code: "UNAUTHORIZED",
			message: "PRIVATE",
			details: { reason: "permission_denied", response: "PRIVATE" },
		});
		const denied = failed(await inRoot(root, () => previewDiff(base)));
		assert.equal(denied.details?.reason, "permission_denied");
		assert.doesNotMatch(JSON.stringify(denied), /PRIVATE/);
		port.failNextFetch = okRead({ projectId: secondProject, revision: "r", files: [] });
		assert.equal(failed(await inRoot(root, () => previewDiff(base))).details?.reason, "project_id_mismatch");
		assert.equal(port.pushCalls, 0);
	} finally {
		await cleanup(root);
	}
});
