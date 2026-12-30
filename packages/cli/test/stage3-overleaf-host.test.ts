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
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolResult } from "@physgo/contracts";
import {
	applyBind,
	applyPull,
	applyPush,
	applyUnbind,
	computeDiff,
	OVERLEAF_BINDING_RELATIVE_PATH,
	overleafBaselineHash,
	overleafLocalStatus,
	overleafManuscripts,
	overleafStatus,
	previewBind,
	previewPull,
	previewPush,
	previewUnbind,
} from "../../features/workflow/src/engine/connectors/overleaf.ts";
import type {
	OverleafRemoteFile,
	OverleafRemoteSnapshot,
	OverleafTransportPort,
} from "../../features/workflow/src/engine/contracts/connectors.ts";
import type { WorkflowResult } from "../../features/workflow/src/engine/contracts/ports.ts";
import { withReadRoots, withWriteAccess } from "../../features/workflow/src/engine/files.ts";
import { failResult, okRead } from "../../features/workflow/src/engine/result.ts";
import { formatJson, resolveStoragePaths, sha256Hex } from "../../features/workflow/src/engine/storage/index.ts";
import { validateApplyToolInput } from "../../features/workflow/src/host/contract.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHost } from "../src/host.ts";

type Row = Record<string, unknown>;

const clock = { now: () => "2026-12-29T10:00:00.000Z" };

const config = { enabled: true } as const;
const PROJECT = "abcdefabcdefabcdefabcde1";
const OTHER_PROJECT = "abcdefabcdefabcdefabcde2";
const HOST_PROJECT = "abcdefabcdefabcdefabcde3";

let writeSequence = 0;

function writeContext(root: string) {
	const sequence = ++writeSequence;
	return {
		projectRoot: root,
		sessionId: "stage3-overleaf-host",
		toolCallId: `stage3-overleaf-host-${sequence}`,
		digest: `stage3-overleaf-host-digest-${sequence}`,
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

function snapshot(root: string) {
	const entries: [string, number | bigint, bigint, string | null][] = [];
	const walk = (dir: string): void => {
		for (const name of readdirSync(dir).sort()) {
			const path = join(dir, name);
			const stat = lstatSync(path, { bigint: true });
			assert.ok(stat.isDirectory() || stat.isFile() || stat.isSymbolicLink(), path);
			const digest = stat.isFile() ? sha(readFileSync(path)) : stat.isSymbolicLink() ? "symlink" : null;
			entries.push([relative(root, path), stat.mode, stat.mtimeNs, digest]);
			if (stat.isDirectory()) walk(path);
		}
	};
	walk(root);
	return entries.sort(([a], [b]) => a.localeCompare(b));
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
	accountScope = "account-one";
	readonly kind = "overleaf" as const;

	disabled = false;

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

	remoteBytes(projectId: string, path: string): Buffer | undefined {
		return this.project(projectId).files.get(path)?.bytes;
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
		return okRead({ revision: `rev-${project.revision}`, requestId: `req-${this.pushCalls}`, files: input.files });
	}
}

function encodeBytes(bytes: Buffer): { readonly encoding: "utf8" | "base64"; readonly content: string } {
	if (bytes.includes(0)) return { encoding: "base64", content: bytes.toString("base64") };
	const text = bytes.toString("utf8");
	if (!Buffer.from(text, "utf8").equals(bytes)) return { encoding: "base64", content: bytes.toString("base64") };
	return { encoding: "utf8", content: text };
}

function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "stage3-overleaf-host-"));
	mkdirSync(join(root, "project", "figures"), { recursive: true });
	return root;
}

function bindingPath(root: string): string {
	return join(root, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"));
}

function bindingJson(root: string): Row {
	return JSON.parse(readFileSync(bindingPath(root), "utf8")) as Row;
}

function latestBackup(root: string, localRoot = "project"): { dir: string; manifest: Row } {
	const backupRoot = join(root, ...localRoot.split("/"), "backup");
	assert.ok(existsSync(backupRoot), "expected an overleaf backup root");
	const names = readdirSync(backupRoot)
		.filter((name) => name.startsWith("overleaf-"))
		.sort();
	assert.ok(names.length > 0, "expected an overleaf backup directory");
	const dir = join(backupRoot, names[names.length - 1]!);
	const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Row;
	return { dir, manifest };
}

async function bindAndVerify(
	root: string,
	port: MockOverleafPort,
	projectId = PROJECT,
	localRoot = "project",
): Promise<void> {
	const preview = checked(
		await inRoot(root, () => previewBind({ projectRoot: root, config, port, clock, projectId, localRoot })),
	) as unknown as Row;
	const fetches = port.fetchCalls;
	checked(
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
	);
	assert.equal(port.fetchCalls, fetches);
	assert.deepEqual(bindingJson(root).baseline, { files: {} });
	await verifyMatchingFiles(root, port);
}

async function verifyMatchingFiles(root: string, port: MockOverleafPort) {
	const preview = checked(await inRoot(root, () => previewPull({ projectRoot: root, config, port, clock })));
	const verified = await applyInRoot(root, () =>
		applyPull({
			projectRoot: root,
			config,
			port,
			clock,
			confirm: { previewDigest: preview.previewDigest, baseStateHash: preview.baseStateHash },
		}),
	);
	checked(verified);
	assert.equal(verified.outcome, "committed");
}

function envelope(result: ToolResult): {
	readonly ok: boolean;
	readonly op: string;
	readonly outcome: string;
	readonly write?: boolean;
	readonly result?: unknown;
	readonly error?: { readonly code: string; readonly message: string };
} {
	const value = result.details as
		| {
				readonly ok: boolean;
				readonly op: string;
				readonly outcome: string;
				readonly write?: boolean;
				readonly result?: unknown;
				readonly error?: { readonly code: string; readonly message: string };
		  }
		| undefined;
	assert.ok(value, JSON.stringify(result).slice(0, 800));
	assert.equal(result.isError === true, !value.ok, JSON.stringify(result).slice(0, 800));
	return value;
}

test("ID-only binding previews a new project folder without writing, and TeX discovery distinguishes existing manuscripts", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "bind-id-only-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const input = { projectRoot: root, config, clock, projectId: PROJECT };
	const existing = mkdtempSync(join(tmpdir(), "existing-paper-"));
	t.after(() => rmSync(existing, { recursive: true, force: true }));
	for (const folder of ["paper", "draft"]) {
		mkdirSync(join(existing, folder));
		writeFileSync(join(existing, folder, "main.tex"), "sample");
		const result = await inRoot(existing, () => previewBind({ ...input, projectRoot: existing }));
		if (folder === "paper") assert.equal(checked(result).localRoot, "paper");
		else assert.equal(failed(result, /Multiple TeX/).code, "CONFLICT");
	}
	const pre = checked(await inRoot(root, () => previewBind(input))) as unknown as Row;
	assert.match(String(pre.summary), /新建空的 project/);
	assert.equal(existsSync(join(root, "project")), false);
	checked(
		await applyInRoot(root, () =>
			applyBind({ ...input, confirm: { previewDigest: pre.previewDigest as string, baseStateHash: null } }),
		),
	);
	assert.equal(bindingJson(root).localRoot, "project");
	assert.deepEqual(readdirSync(join(root, "project")), []);
	for (const dir of ["论文 稿件", "paper", "backup", "PhysGo"]) {
		mkdirSync(join(root, dir));
		writeFileSync(join(root, dir, "main.tex"), "synthetic");
	}
	const found = await inRoot(root, () => overleafManuscripts(root));
	assert.deepEqual(new Set(found.candidates), new Set(["论文 稿件", "paper"]));
});

test("overleaf bind/status/diff/unbind stay local, credential-free, non-destructive, and rebind invalidates old baseline", async () => {
	const root = makeRoot();
	try {
		const mainAbs = join(root, "project", "main.tex");
		writeFileSync(mainAbs, "v1");
		const port = new MockOverleafPort(PROJECT);
		port.setRemote(PROJECT, "main.tex", "v1");

		const beforePreview = snapshot(root);
		const preview = checked(
			await inRoot(root, () =>
				previewBind({ projectRoot: root, config, port, clock, projectId: PROJECT, localRoot: "project" }),
			),
		) as unknown as Row;
		assert.equal(preview.action, "bind");
		assert.equal(preview.changed, true);
		assert.equal(port.pushCalls, 0);
		assert.deepEqual(snapshot(root), beforePreview, "bind preview must not write");

		const beforeWrong = snapshot(root);
		const wrong = await applyInRoot(root, () =>
			applyBind({
				projectRoot: root,
				config,
				port,
				clock,
				projectId: PROJECT,
				localRoot: "project",
				confirm: { previewDigest: "sha256:stale", baseStateHash: null },
			}),
		);
		assert.equal(failed(wrong, /preview|digest/i).code, "CONFLICT");
		assert.deepEqual(snapshot(root), beforeWrong, "wrong confirmation must write nothing");

		const invalidations: Row[] = [];
		const applied = checked(
			await applyInRoot(root, () =>
				applyBind({
					projectRoot: root,
					config,
					port,
					clock,
					projectId: PROJECT,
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
		) as unknown as Row;
		assert.equal(applied.changed, true);
		assert.equal(port.pushCalls, 0, "bind never pushes");
		assert.equal(invalidations.length, 1);
		assert.equal(invalidations[0]!.reason, "bind");
		assert.equal(invalidations[0]!.projectId, PROJECT);
		assert.equal(invalidations[0]!.localRoot, "project");

		const rawBinding = readFileSync(bindingPath(root), "utf8");
		assert.equal(existsSync(bindingPath(root)), true);
		assert.equal(/cookie|token|password|passwd|secret|private_key|session/i.test(rawBinding), false);
		const binding = bindingJson(root);
		assert.deepEqual(Object.keys(binding).sort(), ["baseline", "boundAt", "localRoot", "projectId", "schemaVersion"]);
		assert.equal(binding.schemaVersion, "pg-overleaf-binding-1");
		assert.equal(binding.projectId, PROJECT);
		assert.equal(binding.localRoot, "project");
		assert.equal(port.fetchCalls, 0, "binding must not contact a remote project");
		assert.deepEqual(binding.baseline, { files: {} });
		const beforePull = snapshot(join(root, "project"));
		await verifyMatchingFiles(root, port);
		const baseline = bindingJson(root).baseline as Row;
		assert.equal(baseline.revision, "rev-1");
		assert.deepEqual(baseline.files, { "main.tex": sha("v1") });
		assert.deepEqual(snapshot(join(root, "project")), beforePull, "matching files must not be rewritten");
		assert.equal(readFileSync(mainAbs, "utf8"), "v1");

		const beforeRead = snapshot(root);
		const beforeStatus = port.fetchCalls;
		const status = checked(await inRoot(root, () => overleafStatus({ projectRoot: root, config, port, clock })));
		assert.equal(status.bound, true);
		assert.equal(status.projectId, PROJECT);
		assert.equal(status.enabled, true);
		assert.equal(status.portAvailable, true);
		assert.equal(status.capabilities.diff, true);
		assert.equal(status.remote.available, false);
		assert.equal(status.remote.status, "not_checked");
		const localStatus = checked(
			await inRoot(root, () => overleafLocalStatus(resolveStoragePaths(root), config, port)),
		);
		assert.equal(localStatus.bound, true);
		assert.equal(port.fetchCalls, beforeStatus);
		const diff = computeDiff([{ path: "main.tex", sha256: sha("v1") }], [{ path: "main.tex", sha256: sha("v1") }], {
			files: { "main.tex": sha("v1") },
		});
		assert.deepEqual(
			diff.entries.map((entry) => [entry.path, entry.state]),
			[["main.tex", "same"]],
		);
		assert.deepEqual(snapshot(root), beforeRead, "status/diff must not write");

		const beforeUnbind = snapshot(root);
		const unbindPreview = checked(
			await inRoot(root, () => previewUnbind({ projectRoot: root, clock, projectId: PROJECT })),
		) as unknown as Row;
		assert.deepEqual(snapshot(root), beforeUnbind, "unbind preview must not write");
		const wrongUnbind = await applyInRoot(root, () =>
			applyUnbind({
				projectRoot: root,
				clock,
				projectId: PROJECT,
				confirm: { previewDigest: "sha256:stale", baseStateHash: null },
			}),
		);
		assert.equal(failed(wrongUnbind, /preview|digest/i).code, "CONFLICT");
		assert.equal(existsSync(bindingPath(root)), true);
		const unbound = checked(
			await applyInRoot(root, () =>
				applyUnbind({
					projectRoot: root,
					clock,
					projectId: PROJECT,
					confirm: {
						previewDigest: unbindPreview.previewDigest as string,
						baseStateHash: unbindPreview.baseStateHash as string | null,
					},
				}),
			),
		) as unknown as Row;
		assert.equal(unbound.changed, true);
		assert.equal(existsSync(bindingPath(root)), false);
		assert.equal(readFileSync(mainAbs, "utf8"), "v1", "unbind must preserve local manuscript files");
		const stateBackups = join(root, "state", "backups", "connectors");
		assert.ok(existsSync(stateBackups));
		const backupNames = readdirSync(stateBackups).filter((name) => name.endsWith(".json"));
		assert.ok(backupNames.length >= 1);
		const saved = JSON.parse(readFileSync(join(stateBackups, backupNames[0]!), "utf8")) as Row;
		assert.equal(saved.projectId, PROJECT);
		const afterUnbind = checked(await inRoot(root, () => overleafStatus({ projectRoot: root, config, port, clock })));
		assert.equal(afterUnbind.bound, false);
		const fetchCalls = port.fetchCalls;
		const pushAfterUnbind = await inRoot(root, () =>
			previewPush({ projectRoot: root, config, port, clock, projectId: PROJECT }),
		);
		assert.equal(failed(pushAfterUnbind, /binding|not bound/i).code, "CONFLICT");
		assert.equal(port.fetchCalls, fetchCalls, "unbound push must fail before fetching remote");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}

	const rootRebind = makeRoot();
	try {
		writeFileSync(join(rootRebind, "project", "main.tex"), "v1");
		const port = new MockOverleafPort(PROJECT);
		port.setRemote(PROJECT, "main.tex", "v1");
		port.setRemote(OTHER_PROJECT, "main.tex", "remote2-other");
		await bindAndVerify(rootRebind, port, PROJECT, "project");

		const beforeConflict = snapshot(rootRebind);
		const conflict = await inRoot(rootRebind, () =>
			previewBind({
				projectRoot: rootRebind,
				config,
				port,
				clock,
				projectId: OTHER_PROJECT,
				localRoot: "project",
			}),
		);
		assert.equal(failed(conflict, /already bound|unbind|rebind/i).code, "CONFLICT");
		assert.deepEqual(snapshot(rootRebind), beforeConflict, "conflicting rebind preview must not write");

		const invalidations: Row[] = [];
		const rebindPreview = checked(
			await inRoot(rootRebind, () =>
				previewBind({
					projectRoot: rootRebind,
					config,
					port,
					clock,
					projectId: OTHER_PROJECT,
					localRoot: "project",
					rebind: true,
					invalidateGrant: (event) => {
						invalidations.push(event as unknown as Row);
					},
				}),
			),
		) as unknown as Row;
		checked(
			await applyInRoot(rootRebind, () =>
				applyBind({
					projectRoot: rootRebind,
					config,
					port,
					clock,
					projectId: OTHER_PROJECT,
					localRoot: "project",
					rebind: true,
					confirm: {
						previewDigest: rebindPreview.previewDigest as string,
						baseStateHash: rebindPreview.baseStateHash as string | null,
					},
					invalidateGrant: (event) => {
						invalidations.push(event as unknown as Row);
					},
				}),
			),
		);
		assert.equal(invalidations.length, 1, "confirmed rebind must invalidate the previous grant");
		const event = invalidations[0]!;
		assert.equal(event.reason, "rebind");
		assert.equal(event.previousProjectId, PROJECT);
		assert.equal(event.projectId, OTHER_PROJECT);
		assert.equal(typeof event.previousBaselineHash, "string");
		const rebound = bindingJson(rootRebind);
		assert.equal(rebound.projectId, OTHER_PROJECT);
		assert.deepEqual((rebound.baseline as Row).files, {}, "old baseline must not survive rebind");
		const rebindPush = await inRoot(rootRebind, () =>
			previewPush({ projectRoot: rootRebind, config, port, clock, projectId: OTHER_PROJECT }),
		);
		const error = failed(rebindPush, /conflict/i);
		assert.equal(error.code, "CONFLICT");
		const conflicts = error.details?.conflicts as Row[];
		assert.equal(conflicts[0]!.path, "main.tex");
		assert.equal(conflicts[0]!.state, "missing_baseline_conflict");
	} finally {
		rmSync(rootRebind, { recursive: true, force: true });
	}
});

test("overleaf rejects corrupt binding, escaped or symlink localRoot, and symlinked files with zero writes", async () => {
	const root = makeRoot();
	try {
		const project = join(root, "project");
		writeFileSync(join(project, "main.tex"), "v1");
		const outside = join(root, "outside");
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "secret.tex"), "outside-secret");
		symlinkSync(join(root, "outside"), join(root, "linked-root"));
		symlinkSync(join(outside, "secret.tex"), join(project, "leak.tex"));

		const port = new MockOverleafPort(PROJECT);
		port.setRemote(PROJECT, "main.tex", "v1");
		const before = snapshot(root);
		for (const badLocalRoot of ["../outside", "/tmp/absolute", ".hidden", "state", "project/../outside"]) {
			const result = await inRoot(root, () =>
				previewBind({ projectRoot: root, config, port, clock, projectId: PROJECT, localRoot: badLocalRoot }),
			);
			const error = failed(result, /localRoot|path/i);
			assert.equal(error.code, "PATH_DENIED", badLocalRoot);
			assert.equal(existsSync(bindingPath(root)), false);
		}
		const symlinkRoot = await inRoot(root, () =>
			previewBind({ projectRoot: root, config, port, clock, projectId: PROJECT, localRoot: "linked-root" }),
		);
		const symlinkRootError = failed(symlinkRoot, /symlink/i);
		assert.equal(symlinkRootError.code, "PATH_DENIED");
		assert.equal(symlinkRootError.details?.reason, "local_root_symlink_denied");
		const innerSymlink = await inRoot(root, () =>
			previewBind({ projectRoot: root, config, port, clock, projectId: PROJECT, localRoot: "project" }),
		);
		assert.equal(failed(innerSymlink, /symlink/i).code, "PATH_DENIED");
		assert.equal(port.fetchCalls, 0, "unsafe localRoot/files must fail before touching the remote port");
		assert.equal(port.pushCalls, 0);
		assert.deepEqual(snapshot(root), before, "unsafe localRoot/symlink attempts must write nothing");

		rmSync(join(project, "leak.tex"));
		const connectorsDir = join(root, "state", ".workflow", "connectors");
		mkdirSync(connectorsDir, { recursive: true });
		const path = bindingPath(root);
		const corruptCases: { label: string; raw: string; pattern: RegExp; code: string }[] = [
			{
				label: "malformed JSON",
				raw: "{not-json",
				pattern: /JSON|binding/i,
				code: "STATE_CORRUPT",
			},
			{
				label: "missing baseline",
				raw: formatJson({
					schemaVersion: "pg-overleaf-binding-1",
					projectId: PROJECT,
					localRoot: "project",
					boundAt: clock.now(),
				}),
				pattern: /baseline/i,
				code: "SCHEMA_INVALID",
			},
			{
				label: "credential field",
				raw: formatJson({
					schemaVersion: "pg-overleaf-binding-1",
					projectId: PROJECT,
					localRoot: "project",
					baseline: { files: {} },
					boundAt: clock.now(),
					cookie: "SECRET_COOKIE_SENTINEL",
				}),
				pattern: /credential|secret|field/i,
				code: "SCHEMA_INVALID",
			},
			{
				label: "escaped localRoot",
				raw: formatJson({
					schemaVersion: "pg-overleaf-binding-1",
					projectId: PROJECT,
					localRoot: "../outside",
					baseline: { files: {} },
					boundAt: clock.now(),
				}),
				pattern: /localRoot|path/i,
				code: "SCHEMA_INVALID",
			},
			{
				label: "symlink localRoot",
				raw: formatJson({
					schemaVersion: "pg-overleaf-binding-1",
					projectId: PROJECT,
					localRoot: "linked-root",
					baseline: { files: {} },
					boundAt: clock.now(),
				}),
				pattern: /symlink/i,
				code: "PATH_DENIED",
			},
		];
		for (const item of corruptCases) {
			writeFileSync(path, item.raw);
			const beforeRead = snapshot(root);
			const status = await inRoot(root, () => overleafStatus({ projectRoot: root, config, port, clock }));
			const error = failed(status, item.pattern);
			assert.equal(error.code, item.code, item.label);
			assert.equal(JSON.stringify(error).includes("SECRET_COOKIE_SENTINEL"), false, item.label);
			const push = await inRoot(root, () =>
				previewPush({ projectRoot: root, config, port, clock, projectId: PROJECT }),
			);
			assert.equal(failed(push).code, item.code, item.label);
			assert.deepEqual(snapshot(root), beforeRead, `${item.label} must write nothing`);
		}
		// Legacy settings are diagnosable locally but cannot select a remote.
		writeFileSync(
			path,
			formatJson({
				schemaVersion: "pg-overleaf-binding-1",
				projectId: PROJECT,
				localRoot: "project",
				baseline: { files: {} },
				boundAt: clock.now(),
				endpoint: "legacy",
			}),
		);
		const beforeLegacy = snapshot(root);
		const legacy = checked(await inRoot(root, () => overleafStatus({ projectRoot: root, config, port, clock })));
		assert.equal(legacy.reasonCode, "legacy_binding");
		assert.equal(legacy.bound, false);
		assert.equal(legacy.capabilities.push, false);
		const blocked = await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock }));
		assert.equal(failed(blocked).details?.reason, "legacy_binding");
		assert.deepEqual(snapshot(root), beforeLegacy);
		assert.equal(port.fetchCalls, 0);
		assert.equal(port.pushCalls, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("overleaf push requires matching preview confirm, backs up bytes, pushes once, updates baseline via readback, and reports unknown failures without retry", async () => {
	const root = makeRoot();
	try {
		const mainAbs = join(root, "project", "main.tex");
		writeFileSync(mainAbs, "v1");
		const port = new MockOverleafPort(PROJECT);
		port.setRemote(PROJECT, "main.tex", "v1");
		await bindAndVerify(root, port);
		writeFileSync(mainAbs, "v2-local");

		const diff = computeDiff(
			[{ path: "main.tex", sha256: sha("v2-local") }],
			[{ path: "main.tex", sha256: sha("v1") }],
			{ files: { "main.tex": sha("v1") } },
		);
		assert.equal(diff.entries[0]!.state, "local_changed");
		assert.equal(diff.entries[0]!.localChanged, true);
		assert.equal(diff.entries[0]!.remoteChanged, false);

		const preview = checked(
			await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock })),
		) as unknown as Row;
		assert.equal(preview.changed, true);
		assert.deepEqual(preview.targetFiles, ["main.tex"]);
		assert.equal(port.pushCalls, 0);

		const beforeWrong = snapshot(root);
		const wrong = await applyInRoot(root, () =>
			applyPush({
				projectRoot: root,
				config,
				port,
				clock,
				confirm: { previewDigest: "sha256:stale", baseStateHash: preview.baseStateHash as string | null },
			}),
		);
		assert.equal(failed(wrong, /preview|digest/i).code, "CONFLICT");
		assert.equal(port.pushCalls, 0);
		assert.deepEqual(snapshot(root), beforeWrong, "wrong confirm digest must write nothing");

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
		) as unknown as Row;
		assert.equal(applied.changed, true);
		assert.equal(port.pushCalls, 1, "one confirmed push must call pushFiles exactly once");
		const push = port.lastPush!;
		assert.equal(push.baseRevision, "rev-1");
		assert.deepEqual(
			push.files.map((file) => file.path),
			["main.tex"],
		);
		assert.equal(push.files[0]!.encoding, "utf8");
		assert.equal(push.files[0]!.content, "v2-local");
		assert.equal(push.files[0]!.sha256, sha("v2-local"));
		assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "v2-local");
		assert.equal(readFileSync(mainAbs, "utf8"), "v2-local");

		const backup = latestBackup(root);
		assert.equal(backup.manifest.schemaVersion, "pg-overleaf-backup-1");
		assert.equal(backup.manifest.operation, "push");
		assert.equal(backup.manifest.baseRevision, "rev-1");
		const manifestFiles = backup.manifest.files as Row[];
		assert.deepEqual(
			manifestFiles.map((file) => [file.path, file.sha256]),
			[["main.tex", sha("v2-local")]],
		);
		assert.equal(backup.manifest.filesHash, overleafBaselineHash({ "main.tex": sha("v2-local") }));
		assert.equal(readFileSync(join(backup.dir, "main.tex"), "utf8"), "v2-local");
		assert.equal((applied.backup as Row).relativePath, `project/backup/${backup.dir.split("/").at(-1)}`);

		const readback = applied.readback as Row;
		assert.equal(readback.verified, true);
		assert.deepEqual(readback.verifiedFiles, ["main.tex"]);
		assert.equal(readback.revision, "rev-2");
		const binding = bindingJson(root);
		assert.deepEqual((binding.baseline as Row).files, { "main.tex": sha("v2-local") });
		assert.equal((binding.baseline as Row).revision, "rev-2");

		const noopPreview = checked(
			await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock })),
		) as unknown as Row;
		assert.equal(noopPreview.changed, false);
		assert.deepEqual(noopPreview.targetFiles, []);
		const beforeNoop = snapshot(root);
		const noopResult = await applyInRoot(root, () =>
			applyPush({
				projectRoot: root,
				config,
				port,
				clock,
				confirm: {
					previewDigest: noopPreview.previewDigest as string,
					baseStateHash: noopPreview.baseStateHash as string | null,
				},
			}),
		);
		assert.equal(noopResult.ok, true);
		assert.equal(noopResult.outcome, "read_only");
		if (noopResult.ok) assert.equal((noopResult.data as Row).changed, false);
		assert.equal(port.pushCalls, 1, "unchanged apply must not call pushFiles again");
		assert.deepEqual(snapshot(root), beforeNoop, "no-change apply must not write");

		writeFileSync(mainAbs, "v3-local");
		const failPreview = checked(
			await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock })),
		) as unknown as Row;
		const bindingBeforeFailure = readFileSync(bindingPath(root), "utf8");
		port.failPush = failResult({
			code: "IO_FAILED",
			message: "synthetic offline overleaf push failure RAW_TRANSPORT_DIAGNOSTIC",
			details: { reason: "network_error", raw: "RAW_TRANSPORT_DIAGNOSTIC" },
		});
		const failure = await applyInRoot(root, () =>
			applyPush({
				projectRoot: root,
				config,
				port,
				clock,
				confirm: {
					previewDigest: failPreview.previewDigest as string,
					baseStateHash: failPreview.baseStateHash as string | null,
				},
			}),
		);
		const error = failed(failure, /push|network/i);
		assert.equal(error.code, "IO_FAILED");
		assert.equal(error.details?.reason, "network_error");
		assert.equal(error.details?.remoteVerified, false);
		assert.doesNotMatch(JSON.stringify(failure), /RAW_TRANSPORT_DIAGNOSTIC/);
		assert.equal(error.outcome, "unknown");
		assert.equal(port.pushCalls, 2, "failed push must not be retried automatically");
		assert.equal(readFileSync(bindingPath(root), "utf8"), bindingBeforeFailure, "baseline must not change");
		assert.equal(readFileSync(mainAbs, "utf8"), "v3-local");
		assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "v2-local");
		port.failPush = null;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("overleaf collaborator protection: stale previews and same-file edits conflict with zero push, unrelated remote additions survive, and pull conflicts preserve local while backing up remote", async () => {
	const root = makeRoot();
	try {
		const mainAbs = join(root, "project", "main.tex");
		writeFileSync(mainAbs, "v1");
		const port = new MockOverleafPort(PROJECT);
		port.setRemote(PROJECT, "main.tex", "v1");
		await bindAndVerify(root, port);
		writeFileSync(mainAbs, "v2-local");

		const preview = checked(
			await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock })),
		) as unknown as Row;
		assert.equal(preview.changed, true);
		const baselineBefore = JSON.stringify((bindingJson(root).baseline as Row).files);

		port.setRemote(PROJECT, "main.tex", "teammate-v3");
		const beforeConflict = snapshot(root);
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
		assert.equal(readFileSync(mainAbs, "utf8"), "v2-local");
		assert.equal(JSON.stringify((bindingJson(root).baseline as Row).files), baselineBefore);
		assert.deepEqual(snapshot(root), beforeConflict, "conflicting apply must write nothing");
		const conflicts = error.details?.conflicts as Row[];
		assert.equal(conflicts[0]!.state, "both_changed_conflict");

		// A remote-only unrelated addition bumps the revision after preview:
		// the stale preview must conflict (zero push), and a fresh preview must
		// push only the local file while preserving the collaborator file.
		const rootUnrelated = makeRoot();
		try {
			const unrelatedMain = join(rootUnrelated, "project", "main.tex");
			writeFileSync(unrelatedMain, "v1");
			const portUnrelated = new MockOverleafPort(PROJECT);
			portUnrelated.setRemote(PROJECT, "main.tex", "v1");
			await bindAndVerify(rootUnrelated, portUnrelated);
			writeFileSync(unrelatedMain, "v2-local");
			const stalePreview = checked(
				await inRoot(rootUnrelated, () =>
					previewPush({ projectRoot: rootUnrelated, config, port: portUnrelated, clock }),
				),
			) as unknown as Row;
			const coauthorPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
			portUnrelated.setRemote(PROJECT, "figures/coauthor.png", coauthorPng);
			const staleBaseline = JSON.stringify((bindingJson(rootUnrelated).baseline as Row).files);
			const stale = await applyInRoot(rootUnrelated, () =>
				applyPush({
					projectRoot: rootUnrelated,
					config,
					port: portUnrelated,
					clock,
					confirm: {
						previewDigest: stalePreview.previewDigest as string,
						baseStateHash: stalePreview.baseStateHash as string | null,
					},
				}),
			);
			const staleError = failed(stale, /stale|digest|conflict/i);
			assert.equal(staleError.code, "CONFLICT");
			assert.equal(portUnrelated.pushCalls, 0);
			assert.equal(JSON.stringify((bindingJson(rootUnrelated).baseline as Row).files), staleBaseline);
			assert.equal(readFileSync(unrelatedMain, "utf8"), "v2-local");
			assert.deepEqual(portUnrelated.remoteBytes(PROJECT, "figures/coauthor.png"), coauthorPng);

			const freshPreview = checked(
				await inRoot(rootUnrelated, () =>
					previewPush({ projectRoot: rootUnrelated, config, port: portUnrelated, clock }),
				),
			) as unknown as Row;
			assert.equal(freshPreview.changed, true);
			assert.deepEqual(freshPreview.targetFiles, ["main.tex"]);
			const diffEntries = (freshPreview.diff as Row).entries as Row[];
			assert.equal(diffEntries.find((entry) => entry.path === "figures/coauthor.png")?.state, "remote_only");
			checked(
				await applyInRoot(rootUnrelated, () =>
					applyPush({
						projectRoot: rootUnrelated,
						config,
						port: portUnrelated,
						clock,
						confirm: {
							previewDigest: freshPreview.previewDigest as string,
							baseStateHash: freshPreview.baseStateHash as string | null,
						},
					}),
				),
			);
			assert.equal(portUnrelated.pushCalls, 1);
			assert.equal(portUnrelated.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "v2-local");
			assert.deepEqual(portUnrelated.remoteBytes(PROJECT, "figures/coauthor.png"), coauthorPng);
			const baselineAfter = (bindingJson(rootUnrelated).baseline as Row).files as Row;
			assert.equal(baselineAfter["main.tex"], sha("v2-local"));
			assert.equal(baselineAfter["figures/coauthor.png"], undefined);
		} finally {
			rmSync(rootUnrelated, { recursive: true, force: true });
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}

	const rootPull = makeRoot();
	try {
		const mainAbs = join(rootPull, "project", "main.tex");
		writeFileSync(mainAbs, "v1");
		writeFileSync(join(rootPull, "project", "local-extra.tex"), "local-only");
		const port = new MockOverleafPort(PROJECT);
		port.setRemote(PROJECT, "main.tex", "v1");
		await bindAndVerify(rootPull, port);
		port.setRemote(PROJECT, "main.tex", "remote-v2");
		port.setRemote(PROJECT, "notes.tex", "remote-new");

		const pullPreview = checked(
			await inRoot(rootPull, () => previewPull({ projectRoot: rootPull, config, port, clock })),
		) as unknown as Row;
		assert.equal(pullPreview.changed, true);
		assert.equal(pullPreview.applyable, true);
		assert.deepEqual(pullPreview.targetFiles, ["main.tex", "notes.tex"]);
		checked(
			await applyInRoot(rootPull, () =>
				applyPull({
					projectRoot: rootPull,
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
		assert.equal(readFileSync(mainAbs, "utf8"), "remote-v2");
		assert.equal(readFileSync(join(rootPull, "project", "notes.tex"), "utf8"), "remote-new");
		assert.equal(readFileSync(join(rootPull, "project", "local-extra.tex"), "utf8"), "local-only");
		const pullBackup = latestBackup(rootPull);
		assert.equal(pullBackup.manifest.operation, "pull");
		const pullManifestFiles = pullBackup.manifest.files as Row[];
		assert.equal(pullManifestFiles.find((file) => file.path === "main.tex")?.sha256, sha("v1"));
		assert.equal(readFileSync(join(pullBackup.dir, "main.tex"), "utf8"), "v1");
		const pulledBaseline = (bindingJson(rootPull).baseline as Row).files as Row;
		assert.equal(pulledBaseline["main.tex"], sha("remote-v2"));
		assert.equal(pulledBaseline["notes.tex"], sha("remote-new"));

		writeFileSync(mainAbs, "local-hand-edit");
		port.setRemote(PROJECT, "main.tex", "remote-conflict-v3");
		const conflictPreview = checked(
			await inRoot(rootPull, () => previewPull({ projectRoot: rootPull, config, port, clock })),
		) as unknown as Row;
		assert.equal(conflictPreview.changed, false);
		assert.equal(conflictPreview.applyable, false);
		const previewConflicts = conflictPreview.conflicts as Row[];
		assert.equal(previewConflicts.length, 1);
		assert.equal(previewConflicts[0]!.path, "main.tex");
		assert.equal(previewConflicts[0]!.state, "both_changed_conflict");
		const pullConflict = await applyInRoot(rootPull, () =>
			applyPull({
				projectRoot: rootPull,
				config,
				port,
				clock,
				confirm: {
					previewDigest: conflictPreview.previewDigest as string,
					baseStateHash: conflictPreview.baseStateHash as string | null,
				},
			}),
		);
		const conflictError = failed(pullConflict, /conflict/i);
		assert.equal(conflictError.code, "CONFLICT");
		assert.equal(conflictError.outcome, "not_committed");
		assert.equal(readFileSync(mainAbs, "utf8"), "local-hand-edit", "local edit must be preserved");
		assert.equal(
			((bindingJson(rootPull).baseline as Row).files as Row)["main.tex"],
			sha("remote-v2"),
			"baseline must not change on pull conflict",
		);
		const conflictBackup = latestBackup(rootPull);
		const remoteConflicts = conflictBackup.manifest.remoteConflicts as Row[];
		const remoteMain = remoteConflicts.find((entry) => entry.path === "main.tex");
		assert.ok(remoteMain);
		assert.equal(remoteMain.sha256, sha("remote-conflict-v3"));
		assert.equal(remoteMain.state, "both_changed_conflict");
		assert.equal(readFileSync(join(conflictBackup.dir, String(remoteMain.backupPath)), "utf8"), "remote-conflict-v3");
		const localConflictBackup = (conflictBackup.manifest.files as Row[]).find((file) => file.path === "main.tex");
		assert.equal(localConflictBackup?.sha256, sha("local-hand-edit"));
	} finally {
		rmSync(rootPull, { recursive: true, force: true });
	}

	const rootHook = makeRoot();
	try {
		const mainAbs = join(rootHook, "project", "main.tex");
		writeFileSync(mainAbs, "v1");
		const port = new MockOverleafPort(PROJECT);
		port.setRemote(PROJECT, "main.tex", "v1");
		await bindAndVerify(rootHook, port);
		writeFileSync(mainAbs, "v2-local");
		const preview = checked(
			await inRoot(rootHook, () => previewPush({ projectRoot: rootHook, config, port, clock })),
		) as unknown as Row;
		const baselineBefore = JSON.stringify((bindingJson(rootHook).baseline as Row).files);
		// Collaborator commits right at the push boundary; the beforePush hook
		// mutates remote before the host port validates baseRevision.
		port.beforePush = () => {
			port.setRemote(PROJECT, "main.tex", "race-v3");
		};
		const raced = await applyInRoot(rootHook, () =>
			applyPush({
				projectRoot: rootHook,
				config,
				port,
				clock,
				confirm: {
					previewDigest: preview.previewDigest as string,
					baseStateHash: preview.baseStateHash as string | null,
				},
			}),
		);
		const raceError = failed(raced, /baseRevision|conflict/i);
		assert.equal(raceError.code, "CONFLICT");
		assert.equal(raceError.outcome, "not_committed");
		assert.equal(port.pushCalls, 1, "race attempt reaches pushFiles once and is rejected there");
		assert.equal(readFileSync(mainAbs, "utf8"), "v2-local");
		assert.equal(JSON.stringify((bindingJson(rootHook).baseline as Row).files), baselineBefore);
		assert.equal(port.remoteBytes(PROJECT, "main.tex")?.toString("utf8"), "race-v3");
	} finally {
		rmSync(rootHook, { recursive: true, force: true });
	}
});

test("overleaf binary PNG push/pull uses base64 content with matching byte sha256", async () => {
	const root = makeRoot();
	try {
		const png1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff]);
		const png2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xfe, 0x03]);
		const png3 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xaa, 0xbb, 0xcc]);
		const pngAbs = join(root, "project", "figures", "plot.png");
		writeFileSync(pngAbs, png1);
		const port = new MockOverleafPort(PROJECT);
		port.setRemote(PROJECT, "figures/plot.png", png1);
		await bindAndVerify(root, port);

		writeFileSync(pngAbs, png2);
		const pushPreview = checked(
			await inRoot(root, () => previewPush({ projectRoot: root, config, port, clock })),
		) as unknown as Row;
		assert.deepEqual(pushPreview.targetFiles, ["figures/plot.png"]);
		checked(
			await applyInRoot(root, () =>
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
			),
		);
		assert.equal(port.pushCalls, 1);
		const pushed = port.lastPush!.files[0]!;
		assert.equal(pushed.path, "figures/plot.png");
		assert.equal(pushed.encoding, "base64");
		assert.deepEqual(Buffer.from(pushed.content, "base64"), png2);
		assert.equal(pushed.sha256, sha(png2));
		assert.deepEqual(port.remoteBytes(PROJECT, "figures/plot.png"), png2);
		assert.equal(((bindingJson(root).baseline as Row).files as Row)["figures/plot.png"], sha(png2));

		port.setRemote(PROJECT, "figures/plot.png", png3);
		const pullPreview = checked(
			await inRoot(root, () => previewPull({ projectRoot: root, config, port, clock })),
		) as unknown as Row;
		assert.deepEqual(pullPreview.targetFiles, ["figures/plot.png"]);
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
		const pulledLocal = readFileSync(pngAbs);
		assert.deepEqual(pulledLocal, png3);
		assert.equal(sha(pulledLocal), sha(png3));
		assert.equal(((bindingJson(root).baseline as Row).files as Row)["figures/plot.png"], sha(png3));
		const pullBackup = latestBackup(root);
		const backupEntry = (pullBackup.manifest.files as Row[]).find((file) => file.path === "figures/plot.png");
		assert.equal(backupEntry?.sha256, sha(png2));
		assert.deepEqual(readFileSync(join(pullBackup.dir, "figures", "plot.png")), png2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

async function openOverleafHost(
	t: TestContext,
	port: MockOverleafPort,
): Promise<{
	readonly root: string;
	readonly project: string;
	readonly host: RuntimeHost;
	readonly state: { approvals: number; confirms: number; denyNote: string; optIn: boolean; summary: string };
	readonly applyConnector: (payload: Row) => Promise<ToolResult>;
	readonly readConnectors: (payload?: Row) => Promise<ToolResult>;
}> {
	const root = mkdtempSync(join(tmpdir(), "stage3-overleaf-host-wired-"));
	let host: RuntimeHost | undefined;
	t.after(async () => {
		try {
			if (host) await host.dispose();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	const project = join(cwd, "project");
	const work = join(cwd, "work");
	for (const dir of [cwd, project, work, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	seedProject(project);
	mkdirSync(join(project, "project"), { recursive: true });
	writeFileSync(join(project, "project", "main.tex"), "host-v1");
	writeFileSync(
		join(agentDir, "workflow.json"),
		JSON.stringify({
			schemaVersion: 3,
			projectRoot: project,
			connectors: { overleaf: { enabled: true, projectId: HOST_PROJECT } },
		}),
	);
	const state = { approvals: 0, confirms: 0, denyNote: "", optIn: false, summary: "" };
	host = await createRuntimeHost({
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir, PATH: "/usr/bin:/bin" },
		workflow: "local",
		workflowWriteRoot: work,
		workflowConnectorPorts: { overleaf: port },
		session: { tools: ["workflow_read", "workflow_apply"] },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "synthetic overleaf host fixture" }),
		approvalPort: {
			async requestApproval(request) {
				state.approvals += 1;
				if (request.targets?.[0]?.operation === "workflow_apply:connector:overleaf:pull")
					return { requestId: request.requestId, status: "approved", scope: "session" };
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				assert.equal(request.kind, "workflow_apply");
				assert.match(request.body ?? "", /Preview digest:/);
				state.summary = request.reviewSummary ?? "";
				assert.match(state.summary, /Overleaf · /);
				assert.doesNotMatch(state.summary, /digest|sha256|Proposed input/i);
				state.confirms += 1;
				if (request.sessionChoice !== undefined) assert.equal(request.sessionChoice, !!port.accountScope);
				if (state.denyNote) return { requestId: request.requestId, action: "deny", note: state.denyNote };
				return {
					requestId: request.requestId,
					action: "approve",
					...(request.sessionChoice && state.optIn ? { scope: "session" as const } : {}),
				};
			},
		},
	});
	const activeHost = host;
	return {
		root,
		project,
		host: activeHost,
		state,
		applyConnector: (payload: Row) =>
			activeHost.runtime.executeTool("workflow_apply", {
				op: "connector",
				payload: { connector: "overleaf", ...payload },
			}),
		readConnectors: (payload: Row = {}) =>
			activeHost.runtime.executeTool("workflow_read", {
				op: "inspect",
				payload: { target: "connectors", ...payload },
			}),
	};
}

test("host workflow_apply connector overleaf bind/push is end-to-end with confirmation, backup and baseline readback", async (t) => {
	const port = new MockOverleafPort(HOST_PROJECT);
	port.setRemote(HOST_PROJECT, "main.tex", "host-v1");
	const h = await openOverleafHost(t, port);
	const bindingAbs = join(h.project, ...OVERLEAF_BINDING_RELATIVE_PATH.split("/"));
	const bindPayload = { action: "bind", projectId: HOST_PROJECT };
	const validation = validateApplyToolInput({
		op: "connector",
		payload: { connector: "overleaf", ...bindPayload },
	});
	assert.equal(validation.ok, true, validation.ok ? "" : validation.message);

	const bindResult = envelope(await h.applyConnector(bindPayload));
	assert.equal(bindResult.ok, true, JSON.stringify(bindResult).slice(0, 800));
	assert.equal(bindResult.outcome, "committed");
	assert.equal(bindResult.write, true);
	assert.equal((bindResult.result as Row).localOnly, true);
	assert.equal((bindResult.result as Row).remoteVerified, false);
	assert.equal(h.state.confirms, 1);
	const availability = envelope(await h.readConnectors());
	assert.equal(availability.ok, true, JSON.stringify(availability).slice(0, 800));
	const overleafSummary = ((availability.result as Row).connectors as Row).overleaf as Row;
	assert.equal(overleafSummary.enabled, true);
	assert.equal(overleafSummary.portAvailable, true);
	assert.equal(overleafSummary.remoteStatus, "not_checked");
	assert.equal(overleafSummary.wired, true);
	assert.equal(existsSync(bindingAbs), true, "wired bind must write the binding file");
	const rawBinding = readFileSync(bindingAbs, "utf8");
	assert.equal(/cookie|token|password|passwd|secret|private_key|session/i.test(rawBinding), false);
	assert.equal(port.fetchCalls, 0);
	assert.deepEqual((JSON.parse(rawBinding) as Row).baseline, { files: {} });
	const initialPull = envelope(await h.applyConnector({ action: "pull", projectId: HOST_PROJECT }));
	assert.equal(initialPull.ok, true, JSON.stringify(initialPull).slice(0, 800));
	assert.equal(initialPull.outcome, "committed");
	assert.equal(h.state.confirms, 2);
	assert.equal(h.host.runtime.listSessionGrants()[0]?.targets[0]?.operation, "workflow_apply:connector:overleaf:pull");
	assert.match(h.state.summary, /从远端同步 1 项到本地 · main.tex/);
	assert.deepEqual(bindingJson(h.project).baseline, {
		files: { "main.tex": sha("host-v1") },
		revision: "rev-1",
	});

	writeFileSync(join(h.project, "project", "main.tex"), "host-v2");
	const pushResult = envelope(await h.applyConnector({ action: "push", projectId: HOST_PROJECT }));
	assert.equal(pushResult.ok, true, JSON.stringify(pushResult).slice(0, 800));
	assert.equal(pushResult.outcome, "committed");
	assert.equal(h.state.confirms, 3);
	assert.match(h.state.summary, /向远端推送 1 个文件/);
	assert.equal(port.pushCalls, 1, "confirmed host push must call pushFiles once");
	assert.equal(port.remoteBytes(HOST_PROJECT, "main.tex")?.toString("utf8"), "host-v2");
	assert.equal(
		(((JSON.parse(readFileSync(bindingAbs, "utf8")) as Row).baseline as Row).files as Row)["main.tex"],
		sha("host-v2"),
	);
	const boundInspect = envelope(await h.readConnectors());
	assert.equal(boundInspect.ok, true);
	const overleafBinding = (((boundInspect.result as Row).connectors as Row).overleaf as Row).binding as Row;
	assert.equal(overleafBinding.bound, true);
	assert.equal(overleafBinding.projectId, HOST_PROJECT);
	const push = async (text: string) => {
		writeFileSync(join(h.project, "project", "main.tex"), text);
		return envelope(await h.applyConnector({ action: "push", projectId: HOST_PROJECT }));
	};
	h.state.denyNote = "wait for coauthor";
	const denied = await push("host-v3");
	assert.equal(denied.error?.code, "USER_CANCELLED");
	assert.match(denied.error?.message ?? "", /wait for coauthor/);
	assert.equal(port.pushCalls, 1);
	assert.equal(h.state.confirms, 4);
	h.state.denyNote = "";
	h.state.optIn = true;
	assert.ok((await push("host-v3")).ok);
	assert.ok((await push("host-v4")).ok);
	assert.equal(h.state.confirms, 5);
	port.accountScope = "account-two";
	h.state.denyNote = "wrong account";
	assert.equal((await push("host-v5")).error?.code, "USER_CANCELLED");
	assert.equal(h.state.confirms, 6);
	assert.equal(port.pushCalls, 3);
	port.accountScope = "";
	h.state.denyNote = "";
	assert.ok((await push("host-v5")).ok);
	assert.ok((await push("host-v6")).ok);
	assert.equal(h.state.confirms, 8);
	const local = join(h.project, "project", "main.tex");
	writeFileSync(local, "local edit");
	port.setRemote(HOST_PROJECT, "main.tex", "remote edit");
	for (let n = 0; n < 12; n++) port.setRemote(HOST_PROJECT, "figure" + n + ".tex", "new");
	h.state.denyNote = "cancel backup";
	const approvals = h.state.approvals;
	const conflict = envelope(await h.applyConnector({ action: "pull", projectId: HOST_PROJECT }));
	assert.equal(h.state.approvals, approvals, "reuse the pull gate only");
	assert.equal(h.state.confirms, 9, "still confirm the conflict backup");
	assert.equal(conflict.error?.code, "USER_CANCELLED");
	assert.match(h.state.summary, /1 个冲突文件 · main.tex[\s\S]*backup\/[\s\S]*不会覆盖稿件/);
	assert.doesNotMatch(h.state.summary, /figure\d/);
	assert.equal(readFileSync(local, "utf8"), "local edit");
});
