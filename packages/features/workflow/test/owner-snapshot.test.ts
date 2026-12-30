import assert from "node:assert/strict";
import {
	chmodSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { withReadRoots } from "../src/engine/files.ts";
import { createOwnerSession, readOwner } from "../src/host/owner-exec.ts";
import { createMetadata, restoreStageMetadata, safe, snapshot, snapshotAsync } from "../src/host/owner-snapshot.ts";

function fixture(t: TestContext, count = 0) {
	const root = mkdtempSync(join(tmpdir(), "owner-snapshot-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const base = join(root, "PhysGo");
	mkdirSync(base);
	for (let i = 0; i < count; i++) writeFileSync(join(base, String(i)), "fixture");
	return { root, base };
}
const allow = () => true;
test("The preview yields to other work and reproduces a synchronous, sorted, byte-for-byte recheck", async (t) => {
	const { root, base } = fixture(t, 260);
	for (const dir of [".physgo.lock", "node_modules", ".save-backups"]) {
		mkdirSync(join(base, dir));
		writeFileSync(join(base, dir, ".env"), "filtered");
	}
	writeFileSync(join(root, ".gitignore"), "ignored");
	writeFileSync(join(base, "binary"), Buffer.from([0, 255, 17]));
	mkdirSync(join(root, ".git"));
	writeFileSync(join(root, ".git", "config"), "[core]");
	let tick = false;
	setImmediate(() => {
		tick = true;
	});
	await withReadRoots([root], async () => {
		const sync = snapshot(root, allow);
		assert.equal(tick, false);
		const preview = await snapshotAsync(root, allow);
		assert.equal(tick, true);
		assert.deepEqual([...preview], [...sync]);
		assert.equal(preview.size, 262);
		assert.deepEqual([...(await snapshotAsync(root, allow, true))], [...snapshot(root, allow, true)]);
		assert.equal((await snapshotAsync(root, allow, true)).size, 263);
		writeFileSync(join(base, "binary"), "different");
		assert.notDeepEqual(snapshot(root, allow), preview);
	});
});
test("Read-only routing and status can stage their inputs independently of shared references", async (t) => {
	const { root, base } = fixture(t);
	const library = join(base, "reference", "KeyA");
	const phase = join(base, "phases", "01-test");
	mkdirSync(library, { recursive: true });
	mkdirSync(phase, { recursive: true });
	writeFileSync(join(base, "state.json"), "{}");
	writeFileSync(join(library, "notes.md"), "PRIVATE_NOTES");
	linkSync(join(library, "notes.md"), join(library, "copy.md"));
	const declaration = join(phase, ".physgo-phase.json");
	writeFileSync(declaration, JSON.stringify({ schema_version: 1, primary_type: "general" }));
	linkSync(declaration, join(library, "declaration-copy"));
	const controller: Parameters<typeof readOwner>[0] = async (_execute, write, input) => {
		assert.equal(write, false);
		return { content: [{ type: "text", text: JSON.stringify(input) }], details: {} };
	};
	await withReadRoots([root], async () => {
		for (const op of [
			"next",
			"anchor",
			"phase_refs",
			"roadmap_analyze",
			"archive_list",
			"docs_status",
			"docs_audit",
			"health",
			"health_fix_preview",
			"server_status",
			"state_validate",
		]) {
			const reply = await readOwner(controller, root, { op }, allow);
			assert.equal(reply.ok, true, op);
			assert.deepEqual(reply.result, { op });
		}
		const tree = await snapshotAsync(root, allow, false, undefined, undefined, "PhysGo");
		assert.deepEqual([...tree.keys()], ["PhysGo/phases/01-test/.physgo-phase.json", "PhysGo/state.json"]);
		assert.throws(() => snapshot(root, allow), /hard link/);
		const full = await readOwner(controller, root, { op: "docs_audit", full: true }, allow);
		assert.equal(full.ok, false);
		assert.match(full.error?.message ?? "", /hard link/);
		assert.doesNotMatch(JSON.stringify(full), /PRIVATE_NOTES|owner-snapshot-/);
		writeFileSync(
			join(base, "state.json"),
			JSON.stringify({
				current_synthesis: { evidence: [{ kind: "file", locator: "PhysGo/reference/KeyA/notes.md" }] },
			}),
		);
		for (const op of ["state_validate", "health", "health_fix_preview"]) {
			const report = await readOwner(controller, root, { op }, allow);
			assert.equal(report.ok, false, op);
			assert.match(report.error?.message ?? "", /hard link/);
		}
		writeFileSync(join(library, "approval.json"), "{}");
		writeFileSync(
			join(base, "state.json"),
			JSON.stringify({
				current_synthesis: { approved: { external_ref: { ref: "PhysGo/reference/KeyA/approval.json" } } },
			}),
		);
		const scoped = await snapshotAsync(root, allow, false, undefined, undefined, "project");
		assert.equal(scoped.get("PhysGo/reference/KeyA/approval.json")?.toString(), "{}");
		assert.ok(!scoped.has("PhysGo/reference/KeyA/notes.md"));
	});
});
test("Health skips scratch trees but checks records and their named evidence", async (t) => {
	const { root, base } = fixture(t);
	const scratch = join(base, ".tmp", "run", "payload");
	const phase = join(base, "phases", "01-demo");
	for (const dir of [scratch, phase, join(root, "outputs")]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(scratch, "shared.f90"), "SHARED");
	linkSync(join(scratch, "shared.f90"), join(scratch, "alias.f90"));
	writeFileSync(join(root, "outputs", "simulation.dat"), "");
	truncateSync(join(root, "outputs", "simulation.dat"), 9 * 1024 * 1024);
	const status = join(phase, ".physgo-status.json");
	writeFileSync(
		join(base, "state.json"),
		JSON.stringify({ notes: [{ path: "PhysGo/.tmp/run/payload" }], refs: [{ kind: "dir", locator: "outputs" }] }),
	);
	const result = "PhysGo/.tmp/run/payload/result.txt";
	writeFileSync(join(root, result), "EVIDENCE");
	writeFileSync(status, JSON.stringify({ plans: { "01-01": { assessment: { evidence: [result] } } } }));
	const controller = createOwnerSession();
	await withReadRoots([root], async () => {
		const report = await readOwner(controller, root, { op: "health" }, allow);
		assert.ok(report.ok, JSON.stringify(report));
		assert.equal(report.result.unavailableSources, undefined);
		const dirs = new Set<string>();
		const view = await snapshotAsync(root, allow, false, undefined, undefined, "project", dirs);
		assert.ok(dirs.has("outputs"));
		assert.ok(!view.has("outputs/simulation.dat"));
		assert.equal(view.get(result)?.toString(), "EVIDENCE");
		assert.ok(view.has("PhysGo/phases/01-demo/.physgo-status.json"));
		assert.throws(() => snapshot(root, allow), /hard link/);
		linkSync(join(root, result), join(scratch, "duplicate"));
		const blocked = await readOwner(controller, root, { op: "health" }, allow);
		assert.match(JSON.stringify(blocked), /result\.txt.*hard link/);
		assert.doesNotMatch(JSON.stringify(blocked), /EVIDENCE|shared\.f90|alias\.f90/);
	});
});
test("Owner queries separate historical gaps from active inputs and preserve negative business results", async (t) => {
	const { root, base } = fixture(t);
	const old = join(base, "phases/00-old");
	const active = join(base, "phases/08-active");
	const manuscript = join(base, "project");
	for (const directory of [old, active, manuscript, join(base, "reference/Key")])
		mkdirSync(directory, { recursive: true });
	writeFileSync(join(base, "PROJECT.md"), "# Synthetic project");
	writeFileSync(
		join(base, "state.json"),
		JSON.stringify({ position: { current_phase: "08", current_plan: "08-05" } }),
	);
	writeFileSync(join(active, "08-PLAN.md"), "## 08-05 Current");
	const shared = (file: string, value: string) => {
		writeFileSync(file, value);
		linkSync(file, join(root, file.split("/").at(-1)!));
	};
	const controller = createOwnerSession();
	const query = (op: string, extra = {}) => readOwner(controller, root, { op, ...extra }, allow);
	await withReadRoots([root], async () => {
		mkdirSync(join(active, "work"));
		writeFileSync(join(active, "work/field.dat"), "");
		truncateSync(join(active, "work/field.dat"), 8 * 1024 * 1024 + 1);
		for (const op of ["health", "health_fix_preview"]) {
			const result = await query(op);
			assert.ok(result.ok, JSON.stringify(result));
			assert.equal(result.result.unavailableSources, undefined);
		}
		assert.throws(() => snapshot(root, allow), /Invalid file/);
		const ordinary = await query("next");
		assert.ok(ordinary.ok && ordinary.result.actionCode, JSON.stringify(ordinary));
		shared(join(manuscript, "record.md"), "PRIVATE_MANUSCRIPT");
		assert.deepEqual(await query("next"), ordinary);
		shared(join(old, "00-PLAN.md"), "PRIVATE_HISTORY");
		shared(join(active, ".physgo-phase.json"), JSON.stringify({ schema_version: 1, primary_type: "general" }));
		shared(join(base, "reference/Key/main.tex"), "PRIVATE_REFERENCE");
		for (const op of ["next", "anchor", "phase_refs", "health_fix_preview"]) {
			const view = await query(op, op === "phase_refs" ? { phase: "08" } : {});
			assert.partialDeepStrictEqual(view, { ok: true, result: { complete: false, notAuthorization: true } });
			assert.match(JSON.stringify(view.result.unavailableSources), /00-PLAN\.md.*hard link/);
			assert.doesNotMatch(JSON.stringify(view), /PRIVATE_|owner-snapshot-/);
			if (op === "next") assert.equal(view.result.requiresHuman, true);
			if (op === "health_fix_preview") assert.equal(view.result.confirmationToken, null);
		}
		for (const op of ["docs_status", "docs_audit", "archive_list", "state_validate"])
			assert.equal((await query(op)).ok, true, op);
		assert.partialDeepStrictEqual(await query("review_status", { path: "PhysGo" }), {
			ok: true,
			result: { ok: false },
		});
		assert.partialDeepStrictEqual(await query("proof_validate", { path: "PhysGo/PROJECT.md" }), {
			ok: true,
			result: { valid: false },
		});
		assert.partialDeepStrictEqual(await query("git_pre_check", { files: ["PhysGo/state.json"] }), {
			ok: true,
			result: { ok: false },
		});
		linkSync(join(active, "08-PLAN.md"), join(root, "current-copy"));
		const blocked = await query("next");
		assert.equal(blocked.ok, false);
		assert.match(blocked.error?.message ?? "", /next blocked.*08-PLAN\.md.*hard link/);
		assert.throws(() => snapshot(root, allow), /hard link/);
	});
});
test("Retired Python Overleaf operations are rejected by the owner", async (t) => {
	const { root, base } = fixture(t);
	writeFileSync(join(base, "OVERLEAF.md"), "PRIVATE_HISTORY");
	const controller = createOwnerSession();
	await withReadRoots([root], async () => {
		const list = await readOwner(controller, root, { op: "overleaf_status" }, allow);
		assert.equal(list.ok, false);
		assert.equal(list.error?.code, "OWNER_UNAVAILABLE");
		const preview = await readOwner(controller, root, { op: "overleaf_preview_unbind" }, allow);
		assert.equal(preview.ok, false);
		assert.equal(preview.error?.code, "OWNER_UNAVAILABLE");
	});
});
test("Revocation and cancellation interrupt in-progress previews, including between files", async (t) => {
	const { root } = fixture(t, 256);
	const controller = new AbortController();
	await withReadRoots([root], async () => {
		setImmediate(() => controller.abort());
		await assert.rejects(snapshotAsync(root, allow, false, controller.signal), { name: "AbortError" });
		await assert.rejects(snapshotAsync(root, allow, false, controller.signal), { name: "AbortError" });
		let authorized = true;
		setImmediate(() => {
			authorized = false;
		});
		await assert.rejects(
			snapshotAsync(root, () => authorized),
			/denied/,
		);
	});
	await assert.rejects(snapshotAsync(root, allow), /outside configured roots/);
});
test("Both readers reject forbidden names, links, oversized files and unsafe Git config", async (t) => {
	const { root, base } = fixture(t, 128);
	const path = join(base, "bad");
	for (const name of [".env", "../outside", ".ssh/id_rsa", "nested/auth.json", "key.p12"])
		assert.equal(safe(name), false);
	await withReadRoots([root], async () => {
		async function denied(pattern: RegExp, git = false, check = allow) {
			assert.throws(() => snapshot(root, check, git), pattern);
			await assert.rejects(snapshotAsync(root, check, git), pattern);
		}
		await denied(/denied/, false, () => false);
		const forbidden = join(base, "auth.json");
		writeFileSync(forbidden, "{}");
		await denied(/Unsafe or oversized/);
		rmSync(forbidden);
		symlinkSync(join(base, "0"), path);
		await denied(/link or special file/);
		rmSync(path);
		linkSync(join(base, "0"), path);
		await denied(/link or special file/);
		rmSync(path);
		writeFileSync(path, "");
		truncateSync(path, 8 * 1024 * 1024 + 1);
		await denied(/Invalid file/);
		rmSync(path);
		mkdirSync(join(root, ".git"));
		writeFileSync(join(root, ".git", "config"), "[core]\nhooksPath = value");
		await denied(/Unsafe Git config/, true);
	});
});

test("A link substituted during a preview cannot escape the checked read root", async (t) => {
	const { root, base } = fixture(t, 192);
	const late = join(base, "z-last");
	const hidden = join(root, ".private");
	writeFileSync(late, "old");
	writeFileSync(hidden, "not admitted");
	await withReadRoots([root], async () => {
		const change = setImmediate(() => {
			rmSync(late);
			symlinkSync(hidden, late);
		});
		try {
			await assert.rejects(snapshotAsync(root, allow), /link or special file/);
		} finally {
			clearImmediate(change);
		}
	});
});

function stageDir(t: TestContext) {
	const stage = mkdtempSync(join(tmpdir(), "physgo-owner-"));
	t.after(() => rmSync(stage, { recursive: true, force: true }));
	return stage;
}

test("Two isolated archive previews retain original nanoseconds, file mode and empty directories", async (t) => {
	const { root, base } = fixture(t);
	const name = "PhysGo/证据.txt";
	writeFileSync(join(root, name), "content", { mode: 0o640 });
	chmodSync(join(root, name), 0o640);
	mkdirSync(join(base, "empty", "leaf"), { recursive: true });
	mkdirSync(join(root, ".git"));
	writeFileSync(join(root, ".git", "credentials"), "not for staging");
	const original = lstatSync(join(root, name), { bigint: true });
	const meta = createMetadata();
	const before = await withReadRoots([root], () => snapshotAsync(root, allow, false, undefined, meta));
	assert.deepEqual([...before.keys()], [name]);
	assert.deepEqual(meta.files.get(name), { mode: 0o640, mtimeNs: original.mtimeNs });
	assert.ok(meta.directories.has("PhysGo/empty/leaf"));
	for (let i = 0; i < 2; i++) {
		const stage = stageDir(t);
		mkdirSync(join(stage, "PhysGo"), { mode: 0o700 });
		writeFileSync(join(stage, name), before.get(name)!, { mode: 0o600 });
		await restoreStageMetadata(stage, meta);
		const fresh = createMetadata();
		const after = withReadRoots([stage], () => snapshot(stage, allow, false, fresh));
		assert.deepEqual([...after], [...before]);
		assert.deepEqual(fresh.files, meta.files);
		assert.deepEqual(fresh.directories, meta.directories);
	}
	assert.equal(lstatSync(join(root, name), { bigint: true }).mtimeNs, original.mtimeNs);
});

test("Archive metadata cannot touch a source tree, symlink, hardlink, reserved bits or revoked stage", async (t) => {
	const { root, base } = fixture(t, 1);
	const original = join(base, "0");
	const meta = createMetadata();
	await withReadRoots([root], () => snapshotAsync(root, allow, false, undefined, meta));
	await assert.rejects(restoreStageMetadata(root, meta));
	const stage = stageDir(t);
	mkdirSync(join(stage, "PhysGo"), { mode: 0o700 });
	const copy = join(stage, "PhysGo", "0");
	symlinkSync(original, copy);
	await assert.rejects(restoreStageMetadata(stage, meta));
	rmSync(copy);
	linkSync(original, copy);
	await assert.rejects(restoreStageMetadata(stage, meta));
	rmSync(copy);
	writeFileSync(copy, "fixture", { mode: 0o600 });
	await assert.rejects(restoreStageMetadata(stage, meta, AbortSignal.abort()), { name: "AbortError" });
	meta.files.set("PhysGo/0", { mode: 0o4755, mtimeNs: 1000000001n });
	await assert.rejects(restoreStageMetadata(stage, meta));
	assert.equal(lstatSync(copy).mode & 0o7777, 0o600);
	meta.files.set("PhysGo/0", { mode: 0o600, mtimeNs: 1234567890123456789n });
	await restoreStageMetadata(stage, meta);
	assert.equal(lstatSync(copy, { bigint: true }).mtimeNs, 1234567890123456789n);
	meta.files.set("../unsafe", { mode: 0o600, mtimeNs: 1000000001n });
	await assert.rejects(restoreStageMetadata(stage, meta));
	assert.equal(lstatSync(copy).mode & 0o7777, 0o600);
});

test("An archive cannot silently omit ignored names carried inside phase directories", async (t) => {
	const { root, base } = fixture(t);
	await withReadRoots([root], async () => {
		for (const name of [".git", ".physgo.lock", "node_modules", ".owner-backups"]) {
			const omitted = join(base, "phases", "01-X", name);
			mkdirSync(omitted, { recursive: true });
			await assert.rejects(snapshotAsync(root, allow, false, undefined, createMetadata()), /Unsafe archive/);
			assert.throws(() => snapshot(root, allow, false, createMetadata()), /Unsafe archive/);
			rmSync(omitted, { recursive: true });
		}
		await assert.rejects(snapshotAsync(root, allow, true, undefined, createMetadata()));
	});
});

test("Only routing reads omit phase work products, without skipping phase documents or write checks", async (t) => {
	const { root, base } = fixture(t);
	const phase = join(base, "phases", "01-research");
	const work = join(phase, "work");
	mkdirSync(work, { recursive: true });
	writeFileSync(join(phase, "01-PLAN.md"), "Read this");
	const data = join(work, "sample.dat");
	writeFileSync(data, "");
	truncateSync(data, 8 * 1024 * 1024 + 1);
	await withReadRoots([root], async () => {
		const preview = () => snapshotAsync(root, allow, false, undefined, undefined, "PhysGo");
		await assert.rejects(snapshotAsync(root, allow), /Invalid file/);
		const limited = await preview();
		assert.deepEqual([...limited.keys()], ["PhysGo/phases/01-research/01-PLAN.md"]);
		await assert.rejects(
			snapshotAsync(root, (path) => path !== work, false, undefined, undefined, "PhysGo"),
			/denied/,
		);
		writeFileSync(join(phase, "broken.md"), "");
		truncateSync(join(phase, "broken.md"), 8 * 1024 * 1024 + 1);
		await assert.rejects(preview(), /Invalid file/);
	});
});
