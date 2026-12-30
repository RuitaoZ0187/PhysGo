import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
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
import test, { type TestContext } from "node:test";
import {
	inspectRecovery,
	lookupReceipt,
	type RecoveryOptions,
	recoverPending,
	withRecovery,
} from "../src/engine/recovery.ts";

const state = "state/state.json";
const record = "records/R2.json";
const doc = "CONTEXT.md";
const targets = { [record]: "new result", [doc]: "updated context", [state]: '{"revision":2}' };
function fixture(t: TestContext) {
	const projectRoot = mkdtempSync(join(tmpdir(), "workflow-recovery-"));
	t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
	for (const dir of ["state", "records"]) mkdirSync(join(projectRoot, dir));
	writeFileSync(join(projectRoot, state), '{"revision":1}');
	writeFileSync(join(projectRoot, doc), "old context");
	return { projectRoot, sessionId: "session-a", toolCallId: "request/1", digest: "input-a", targets };
}

function snapshot(root: string) {
	return Object.fromEntries(
		readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((f) => f.isFile())
			.map((f) => [join(f.parentPath, f.name), readFileSync(join(f.parentPath, f.name), "utf8")]),
	);
}

// Kill the writer before it can unwind, so the parent can only use durable evidence.
function crash(opts: RecoveryOptions, stage: string) {
	const url = new URL("../src/engine/recovery.ts", import.meta.url).href;
	const script = `
		import {mkdirSync,unlinkSync,writeFileSync} from "node:fs";
		import {dirname,join} from "node:path";
		import {withRecovery} from ${JSON.stringify(url)};
		const options = JSON.parse(process.argv[1],(_key,value)=>value?.type==='Buffer'?Buffer.from(value.data):value);
		const stage = process.argv[2];
		const put = (path, data = options.targets[path]) => writeFileSync(join(options.projectRoot,path),data);
		await withRecovery(options,async()=>{
			if(stage==="early") process.exit(71);
			if(["dir","moved","apply"].includes(stage)){
				for(const [path,data] of Object.entries(options.targets)){
					if(stage==="moved" && path==="state/state.json") process.exit(71);
					const file=join(options.projectRoot,path);
					mkdirSync(dirname(file),{recursive:true});
					if(stage==="dir") process.exit(71);
					if(data===null) unlinkSync(file);
					else put(path,data);
				}
				process.exit(71);
			}
			if(stage==="temp") {put("records/.R2.json.tmp-test","staged");process.exit(71);}
			put("records/R2.json");
			put("CONTEXT.md");
			if(stage==="partial") process.exit(71);
			if(stage==="foreign") {put("CONTEXT.md","manual edit");process.exit(71);}
			put("state/state.json");
			if(stage==="inconsistent") put("CONTEXT.md","old context");
			process.exit(71);
		});
	`;
	const child = spawnSync(
		process.execPath,
		["--max-old-space-size=128", "--input-type=module", "-e", script, JSON.stringify(opts), stage],
		{
			cwd: opts.projectRoot,
			env: { HOME: opts.projectRoot, TMPDIR: opts.projectRoot, PI_CODING_AGENT_DIR: opts.projectRoot },
			encoding: "utf8",
			timeout: 5000,
		},
	);
	assert.equal(child.status, 71, child.stderr);
}

for (const [stage, status] of [
	["temp", "rolled_back_old"],
	["partial", "restored_old"],
	["committed", "kept_committed_new"],
] as const) {
	test(`G07 restart after ${stage} preserves a complete version and never replays`, async (t) => {
		const options = fixture(t);
		const { projectRoot } = options;
		crash(options, stage);
		const before = snapshot(projectRoot);
		assert.equal(inspectRecovery(projectRoot).status, status);
		assert.equal(inspectRecovery(projectRoot).canWrite, false);
		assert.equal(lookupReceipt(options), null);
		assert.deepEqual(snapshot(projectRoot), before);
		const result = recoverPending(projectRoot);
		assert.equal(result.status, status);
		assert.equal(result.canWrite, true);
		const committed = stage === "committed";
		const after = snapshot(projectRoot);
		assert.equal(after[join(projectRoot, state)], committed ? targets[state] : '{"revision":1}');
		assert.equal(after[join(projectRoot, doc)], committed ? targets[doc] : "old context");
		assert.equal(after[join(projectRoot, record)], committed ? targets[record] : undefined);
		assert.equal(lookupReceipt(options)?.outcome, committed ? "committed" : "not_committed");
		assert.equal(recoverPending(projectRoot).status, "clean");
		await assert.rejects(
			withRecovery(options, async () => assert.fail("replay")),
			{ code: "REPLAY" },
		);
		assert.throws(() => lookupReceipt({ ...options, digest: "different" }), { code: "CONFLICT" });
		assert.deepEqual(snapshot(projectRoot), after);
	});
}
for (const stage of ["foreign", "inconsistent", "missing-backup", "bad-metadata"]) {
	test(`G07 unresolved ${stage} preserves files and blocks a different write`, async (t) => {
		const options = fixture(t);
		const { projectRoot } = options;
		crash(options, stage === "foreign" || stage === "inconsistent" ? stage : "partial");
		if (stage === "missing-backup") {
			const backup = Object.entries(snapshot(projectRoot)).find(
				([file, value]) => file.includes("/backups/") && value === "old context",
			);
			assert.ok(backup);
			rmSync(backup[0]);
		}
		if (stage === "bad-metadata") writeFileSync(join(projectRoot, "state/.workflow/pending.json"), "{");
		const before = snapshot(projectRoot);
		assert.equal(inspectRecovery(projectRoot).status, "unknown");
		assert.throws(() => recoverPending(projectRoot), { code: "UNKNOWN" });
		await assert.rejects(
			withRecovery({ ...options, toolCallId: "another" }, async () => assert.fail("write")),
			{ code: "UNKNOWN" },
		);
		assert.deepEqual(snapshot(projectRoot), before);
	});
}
test("G07 exception between rename and readback restores every changed file", async (t) => {
	const opts = fixture(t);
	await assert.rejects(
		withRecovery(opts, async () => {
			writeFileSync(join(opts.projectRoot, doc), targets[doc]);
			throw new Error("lost readback");
		}),
		/lost readback/,
	);
	assert.equal(readFileSync(join(opts.projectRoot, doc), "utf8"), "old context");
	assert.equal(lookupReceipt(opts)?.outcome, "not_committed");
});
test("G07 success returns callback result and records a durable receipt", async (t) => {
	const opts = fixture(t);
	const response = await withRecovery(opts, async () => {
		for (const [name, content] of Object.entries(targets)) writeFileSync(join(opts.projectRoot, name), content);
		return 42;
	});
	assert.equal(response, 42);
	assert.equal(lookupReceipt(opts)?.outcome, "committed");
	assert.equal(inspectRecovery(opts.projectRoot).status, "clean");
});
test("G07 refuses symlinked metadata and paths outside the write set", async (t) => {
	const opts = fixture(t);
	for (const path of ["../bad", "state/.workflow/lock.json", "state/backups/other", "records/../R2.json"]) {
		await assert.rejects(
			withRecovery({ ...opts, targets: { ...targets, [path]: "bad" } }, async () => assert.fail("write")),
			{ code: "CONFLICT" },
		);
	}
	symlinkSync(join(opts.projectRoot, "records"), join(opts.projectRoot, "state/.workflow"));
	assert.equal(inspectRecovery(opts.projectRoot).status, "unknown");
	await assert.rejects(
		withRecovery(opts, async () => assert.fail("write")),
		{ code: "UNKNOWN" },
	);
	assert.deepEqual(readdirSync(join(opts.projectRoot, "records")), []);
});
test("G07 refuses stale confirmed bytes before backup and checks session authority at commit", async (t) => {
	const opts = fixture(t);
	const before = snapshot(opts.projectRoot);
	await assert.rejects(
		withRecovery({ ...opts, baseStateHash: `sha256:${"0".repeat(64)}` }, async () => assert.fail("stale state")),
		{ code: "CONFLICT" },
	);
	assert.deepEqual(snapshot(opts.projectRoot), before);
	let checks = 0;
	await assert.rejects(
		withRecovery(
			{
				...opts,
				assertActive() {
					if (++checks === 3) throw new Error("session changed");
				},
			},
			async () => assert.fail("stale session"),
		),
		/session changed/,
	);
	assert.equal(lookupReceipt(opts)?.outcome, "not_committed");
	assert.equal(inspectRecovery(opts.projectRoot).status, "clean");
});
test("G07 verified commit survives a thrown acknowledgement and malformed receipt blocks replay", async (t) => {
	const opts = fixture(t);
	await assert.rejects(
		withRecovery(opts, async () => {
			for (const [name, content] of Object.entries(targets)) writeFileSync(join(opts.projectRoot, name), content);
			throw new Error("lost acknowledgement");
		}),
		{ code: "REPLAY" },
	);
	assert.equal(lookupReceipt(opts)?.outcome, "committed");
	const dir = join(opts.projectRoot, "state/.workflow/receipts");
	const file = join(dir, readdirSync(dir)[0]);
	writeFileSync(file, readFileSync(file, "utf8").replace("committed", "not_committed"));
	const before = snapshot(opts.projectRoot);
	assert.throws(() => lookupReceipt(opts), { code: "UNKNOWN" });
	await assert.rejects(
		withRecovery(opts, async () => assert.fail("receipt corrupted")),
		{ code: "UNKNOWN" },
	);
	assert.deepEqual(snapshot(opts.projectRoot), before);
});
test("G07 verifies a write failure against disk before returning it to the caller", async (t) => {
	const opts = fixture(t);
	await assert.rejects(
		withRecovery(opts, async () => {
			for (const [name, content] of Object.entries(targets)) writeFileSync(join(opts.projectRoot, name), content);
			return { ok: false, outcome: "not_committed" };
		}),
		{ code: "REPLAY" },
	);
	assert.equal(lookupReceipt(opts)?.outcome, "committed");
});

function initFixture(t: TestContext) {
	const projectRoot = mkdtempSync(join(tmpdir(), "workflow-init-"));
	t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
	mkdirSync(join(projectRoot, "state/.workflow"), { recursive: true });
	writeFileSync(join(projectRoot, "state/.workflow/lock.json"), "lock");
	return {
		projectRoot,
		sessionId: "s",
		toolCallId: "init",
		digest: "d",
		baseStateHash: null,
		targets: { [state]: "first" },
	};
}
for (const committed of [false, true]) {
	test(`G07 interrupted init with committed=${committed}`, async (t) => {
		const opts = initFixture(t);
		crash(opts, committed ? "apply" : "early");
		const before = snapshot(opts.projectRoot);
		assert.equal(inspectRecovery(opts.projectRoot).status, committed ? "kept_committed_new" : "rolled_back_old");
		assert.deepEqual(snapshot(opts.projectRoot), before);
		assert.equal(recoverPending(opts.projectRoot).canWrite, true);
		assert.equal(lookupReceipt(opts)?.outcome, committed ? "committed" : "not_committed");
		assert.equal(lookupReceipt(opts)?.stateHash === null, !committed);
		await assert.rejects(
			withRecovery(opts, async () => assert.fail("replayed")),
			{ code: "REPLAY" },
		);
		if (!committed)
			await withRecovery({ ...opts, toolCallId: "another" }, async () =>
				writeFileSync(join(opts.projectRoot, state), "first"),
			);
		assert.equal(readFileSync(join(opts.projectRoot, state), "utf8"), "first");
	});
}
test("G07 absent state requires explicit state-only init in an empty project", async (t) => {
	const opts = initFixture(t);
	const deny = async (options: RecoveryOptions) =>
		assert.rejects(
			withRecovery(options, async () => assert.fail("unexpected init")),
			{ code: "CONFLICT" },
		);
	await deny({ ...opts, baseStateHash: undefined });
	await deny({ ...opts, targets: { ...opts.targets, [doc]: "extra" } });
	await deny({ ...opts, createDirs: ["phases/01-test"] });
	writeFileSync(join(opts.projectRoot, doc), "existing");
	await deny(opts);
	await deny({ ...opts, projectRoot: fixture(t).projectRoot });
});
const phase = "phases/01.2-energy";
const archive = "archived/phases/20261227T000000000Z-01.2";
const binary = Buffer.from([0, 255, 173, 2]);
const sample = `${phase}/work/test.bin`;
const payload = `${archive}/files/${sample}`;
function archiveFixture(t: TestContext) {
	const { projectRoot, ...call } = fixture(t);
	mkdirSync(join(projectRoot, phase, "work"), { recursive: true });
	writeFileSync(join(projectRoot, sample), binary);
	const targets: Record<string, string | Buffer | null> = {
		[payload]: binary,
		[`${archive}/MANIFEST.json`]: "manifest",
		[`${phase}/ARCHIVED.md`]: "stub",
		[`${phase}/ARCHIVED.json`]: "stub-json",
		"archived/ARCHIVE-LOG.jsonl": "log",
		"archived/HEAD.json": "head",
		[sample]: null,
		[state]: "archived",
	};
	return { ...call, projectRoot, targets };
}
for (const stage of ["dir", "moved", "apply"]) {
	test(`G07 interrupted phase archive at ${stage} reconciles exact bytes without replay`, async (t) => {
		const opts = archiveFixture(t);
		crash(opts, stage);
		const before = snapshot(opts.projectRoot);
		const committed = stage === "apply";
		assert.equal(inspectRecovery(opts.projectRoot).status, committed ? "kept_committed_new" : "restored_old");
		assert.deepEqual(snapshot(opts.projectRoot), before);
		assert.equal(recoverPending(opts.projectRoot).canWrite, true);
		assert.equal(existsSync(join(opts.projectRoot, archive)), committed);
		assert.equal(existsSync(join(opts.projectRoot, sample)), !committed);
		assert.deepEqual(readFileSync(join(opts.projectRoot, committed ? payload : sample)), binary);
		assert.equal(lookupReceipt(opts)?.outcome, committed ? "committed" : "not_committed");
		await assert.rejects(
			withRecovery(opts, async () => assert.fail("replayed")),
			{ code: "REPLAY" },
		);
	});
}
test("G07 phase directories are tracked even when the phase has no files", async (t) => {
	const opts = fixture(t);
	await assert.rejects(
		withRecovery({ ...opts, createDirs: [phase] }, async () => {
			mkdirSync(join(opts.projectRoot, phase), { recursive: true });
			throw new Error("stop");
		}),
		/stop/,
	);
	assert.equal(existsSync(join(opts.projectRoot, phase)), false);
});
test("G07 rejects unmatched and malformed archive, phase and approval paths", async (t) => {
	const opts = archiveFixture(t);
	const before = snapshot(opts.projectRoot);
	const deny = async (options: RecoveryOptions) =>
		assert.rejects(
			withRecovery(options, async () => assert.fail("unauthorized path")),
			{ code: "CONFLICT" },
		);
	for (const path of [
		"state/.workflow/plan-approvals/../lock.json",
		"state/.workflow/plan-approvals/1.json",
		"phases/01-test/02-01-PLAN.md",
		`${phase}/01.2-00-PLAN.md`,
		`${phase}/work/foo`,
		`${archive}/files/state/state.json`,
		`${archive}/files/${phase}/../other`,
		`${archive}/files/${phase}/.git/config`,
		`${archive}/files/phases/02-test/REVIEW.json`,
		"archived/HEAD.json",
	]) {
		await deny({ ...opts, targets: { ...targets, [path]: "unexpected" } });
	}
	await deny({ ...opts, targets: { ...opts.targets, [payload]: "different bytes" } });
	await deny({ ...opts, createDirs: ["state/.workflow/receipts"] });
	assert.deepEqual(snapshot(opts.projectRoot), before);
});
test("G07 ordinary phase, plan approval, review and close use canonical names", async (t) => {
	const opts = fixture(t);
	const plan = {
		[state]: "next",
		[`${phase}/01.2-01-PLAN.md`]: "plan",
		"state/.workflow/plan-approvals/01.2.json": "approval",
		[`${phase}/01.2-SUMMARY.md`]: "summary",
		[`${phase}/REVIEW.json`]: "review",
		[`${phase}/CLOSE.json`]: "close",
	};
	await withRecovery({ ...opts, targets: plan }, async () => {
		for (const [path, data] of Object.entries(plan)) {
			mkdirSync(dirname(join(opts.projectRoot, path)), { recursive: true });
			writeFileSync(join(opts.projectRoot, path), data);
		}
	});
	assert.equal(lookupReceipt(opts)?.outcome, "committed");
});
test("G07 restore verifies package bytes and recovers interrupted stub removal", async (t) => {
	const opts = archiveFixture(t);
	crash(opts, "apply");
	recoverPending(opts.projectRoot);
	const restore = {
		...opts,
		toolCallId: "restore",
		restoreFrom: archive,
		targets: {
			[sample]: binary,
			[`${phase}/ARCHIVED.md`]: null,
			[`${phase}/ARCHIVED.json`]: null,
			"archived/ARCHIVE-LOG.jsonl": "restored log",
			"archived/HEAD.json": "restored head",
			[state]: "restored",
		},
	};
	await assert.rejects(
		withRecovery({ ...restore, targets: { ...restore.targets, [sample]: "wrong bytes" } }, async () =>
			assert.fail("bad package"),
		),
		{ code: "CONFLICT" },
	);
	crash(restore, "moved");
	assert.equal(recoverPending(opts.projectRoot).status, "restored_old");
	assert.deepEqual(readFileSync(join(opts.projectRoot, payload)), binary);
	assert.equal(existsSync(join(opts.projectRoot, sample)), false);
	assert.equal(readFileSync(join(opts.projectRoot, phase, "ARCHIVED.json"), "utf8"), "stub-json");
	assert.equal(lookupReceipt(restore)?.outcome, "not_committed");
});

test("G07 restore never removes foreign content from a new package directory", (t) => {
	const opts = archiveFixture(t);
	crash(opts, "dir");
	const foreign = join(opts.projectRoot, archive, "manual.txt");
	writeFileSync(foreign, "unrecognized");
	assert.throws(() => recoverPending(opts.projectRoot), { code: "UNKNOWN" });
	assert.equal(readFileSync(foreign, "utf8"), "unrecognized");
	assert.equal(inspectRecovery(opts.projectRoot).canWrite, false);
	assert.equal(lookupReceipt(opts), null);
});

test("G07 checkpoint, claim source and batch bibliography paths settle together", async (t) => {
	const opts = fixture(t);
	const references = {
		"references/index.md": "index",
		"references/ref.bib": "bibliography",
		"references/Smith:1990/main.md": "main",
		"references/Smith:1990/notes.md": "notes",
		"records/claim-sources/M1.1.json": "source",
		[`${phase}/work/CHECKPOINTS.md`]: "checkpoint",
		[state]: "next",
	};
	await withRecovery(
		{
			...opts,
			targets: references,
			createDirs: ["references", "references/Smith:1990", "records/claim-sources", `${phase}/work`],
		},
		async () => {
			for (const [path, data] of Object.entries(references)) {
				mkdirSync(dirname(join(opts.projectRoot, path)), { recursive: true });
				writeFileSync(join(opts.projectRoot, path), data);
			}
		},
	);
	assert.equal(lookupReceipt(opts)?.outcome, "committed");
});

for (const complete of [false, true]) {
	test(`G07 file-only crash with complete=${complete} keeps one consistent artifact set`, (t) => {
		const opts = fixture(t);
		const names = ["project/main.brief.md", "project/main.tex"];
		const root = opts.projectRoot;
		mkdirSync(join(root, "project"));
		writeFileSync(join(root, names[0]), "old");
		const script = `
 import {writeFileSync} from "node:fs";
 import {join} from "node:path";
 import {withWriteAccess} from ${JSON.stringify(new URL("../src/engine/files.ts", import.meta.url).href)};
 import {withArtifacts} from ${JSON.stringify(new URL("../src/engine/recovery.ts", import.meta.url).href)};
 const opts=${JSON.stringify(opts)};
 const writes=${JSON.stringify(names)}.map(relativePath=>({relativePath,content:"updated"}));
 withWriteAccess({...opts,assertActive(){},unchanged:()=>true},()=>{
 withArtifacts(opts.projectRoot,writes,()=>{
 for(const file of writes.slice(0,${complete ? 2 : 1}))writeFileSync(join(opts.projectRoot,file.relativePath),file.content);
 process.exit(73);
 });
 });
 `;
		const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
			encoding: "utf8",
			timeout: 6000,
		});
		assert.equal(result.status, 73, result.stderr);
		assert.equal(inspectRecovery(root).canWrite, false);
		assert.equal(recoverPending(root).status, complete ? "kept_committed_new" : "restored_old");
		assert.equal(readFileSync(join(root, names[0]), "utf8"), complete ? "updated" : "old");
		assert.equal(existsSync(join(root, names[1])), complete);
		assert.equal(readFileSync(join(root, state), "utf8"), '{"revision":1}');
		assert.equal(lookupReceipt(opts)?.outcome, complete ? "committed" : "not_committed");
	});
}

test("aborting a confirmed operation releases only its own project lock", async (t) => {
	const opts = fixture(t);
	const { withReadRoots, withWriteAccess } = await import("../src/engine/files.ts");
	const { withProjectLock, resolveStoragePaths } = await import("../src/engine/storage/index.ts");
	let active = true;
	await withReadRoots([opts.projectRoot], () =>
		withWriteAccess(
			{
				...opts,
				unchanged: () => active,
				assertActive() {
					assert.equal(active, true);
				},
			},
			async () => {
				const paths = resolveStoragePaths(opts.projectRoot);
				await withProjectLock(paths, "aborted", () => {
					active = false;
				});
				assert.equal(existsSync(join(paths.workflowDir, "lock.json")), false);
				active = true;
				await withProjectLock(paths, "next", () => {
					writeFileSync(join(paths.workflowDir, "lock.json"), JSON.stringify({ token: "replacement" }));
					active = false;
				});
				assert.equal(JSON.parse(readFileSync(join(paths.workflowDir, "lock.json"), "utf8")).token, "replacement");
			},
		),
	);
});
