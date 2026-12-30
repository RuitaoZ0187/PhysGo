import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { OverleafApiError, OverleafAuthError, OverleafSyncError } from "../src/overleaf/errors.ts";
import {
	applyPull,
	applyPush,
	localEntry,
	matchesIgnore,
	mimeFor,
	type OverleafUploader,
	type PushPlan,
	parseLastUpdated,
	planPull,
	planPush,
} from "../src/overleaf/sync.ts";

function makeZip(files: Record<string, string | Buffer>, deflate = false): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const [name, value] of Object.entries(files)) {
		const content = Buffer.isBuffer(value) ? value : Buffer.from(value);
		const nameBytes = Buffer.from(name, "utf8");
		const method = deflate ? 8 : 0;
		const data = deflate ? deflateRawSync(content) : content;
		const local = Buffer.alloc(30);
		const crc = crc32(content) >>> 0;
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(content.length, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		locals.push(local, nameBytes, data);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(content.length, 24);
		central.writeUInt16LE(nameBytes.length, 28);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, nameBytes);
		offset += 30 + nameBytes.length + data.length;
	}
	const centralBuffer = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(Object.keys(files).length, 8);
	eocd.writeUInt16LE(Object.keys(files).length, 10);
	eocd.writeUInt32LE(centralBuffer.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, centralBuffer, eocd]);
}

function withDir(t: { after(fn: () => void): void }): string {
	const dir = mkdtempSync(join(tmpdir(), "pg-overleaf-sync-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function setMtime(path: string, seconds: number): void {
	utimesSync(path, seconds, seconds);
}

test("planPull applies olignore and reports new, updated, unchanged and deleted files", (t) => {
	const dir = withDir(t);
	writeFileSync(join(dir, "same.tex"), "same");
	writeFileSync(join(dir, "manuscript.tex"), "local-old");
	setMtime(join(dir, "manuscript.tex"), 1_000_000_000);
	writeFileSync(join(dir, "old.tex"), "x");
	writeFileSync(join(dir, "sample.aux"), "build");
	writeFileSync(join(dir, "sample.pdf"), "build");
	mkdirSync(join(dir, "figures"));
	writeFileSync(join(dir, "figures/f1.png"), "fig");
	const zip = makeZip(
		{
			"same.tex": "same",
			"manuscript.tex": "remote-new",
			"remote_new.tex": "x",
			"figures/f1.png": "fig",
			"build/out.pdf": "junk",
		},
		true,
	);
	const plan = planPull(zip, dir, "2026-08-25T14:06:55.997Z", ["*.aux", "*.pdf", "build/*"]);
	assert.deepEqual(plan.new, ["remote_new.tex"]);
	assert.deepEqual(plan.updated, ["manuscript.tex"]);
	assert.deepEqual(plan.unchanged, ["figures/f1.png", "same.tex"]);
	assert.deepEqual(plan.deleted, ["old.tex"]);
	assert.deepEqual(plan.skipped, []);
	const backed = applyPull(zip, plan, dir, join(dir, "backup"));
	assert.deepEqual(backed, ["old.tex"]);
	assert.equal(readFileSync(join(dir, "manuscript.tex"), "utf8"), "remote-new");
	assert.equal(readFileSync(join(dir, "remote_new.tex"), "utf8"), "x");
	assert.equal(readFileSync(join(dir, "sample.aux"), "utf8"), "build");
	assert.equal(readFileSync(join(dir, "sample.pdf"), "utf8"), "build");
	assert.throws(() => readFileSync(join(dir, "old.tex")));
});

test("planPull skips local edits newer than the remote timestamp", (t) => {
	const dir = withDir(t);
	writeFileSync(join(dir, "manuscript.tex"), "local-new-edit");
	setMtime(join(dir, "manuscript.tex"), 2_000_000_000);
	const zip = makeZip({ "manuscript.tex": "remote-old" });
	const plan = planPull(zip, dir, "2026-08-25T14:06:55.997Z");
	assert.deepEqual(plan.skipped, ["manuscript.tex"]);
	assert.deepEqual(plan.updated, []);
	const backed = applyPull(zip, plan, dir);
	assert.deepEqual(backed, []);
	assert.equal(readFileSync(join(dir, "manuscript.tex"), "utf8"), "local-new-edit");
});

test("planPull deletes local-only files and applyPull can back them up", (t) => {
	const dir = withDir(t);
	const backup = join(dir, "backup");
	writeFileSync(join(dir, "local-notes.md"), "local-only");
	const zip = makeZip({ "keep.tex": "y" });
	const plan = planPull(zip, dir, null);
	assert.deepEqual(plan.deleted, ["local-notes.md"]);
	const backed = applyPull(zip, plan, dir, backup);
	assert.deepEqual(backed, ["local-notes.md"]);
	assert.equal(readFileSync(join(backup, "local-notes.md"), "utf8"), "local-only");
	assert.throws(() => readFileSync(join(dir, "local-notes.md")));
	assert.equal(readFileSync(join(dir, "keep.tex"), "utf8"), "y");
});

test("planPush reports new, updated, remote_only and unchanged while honoring ignore and mtime", (t) => {
	const dir = withDir(t);
	mkdirSync(join(dir, "figures"));
	mkdirSync(join(dir, "build"));
	writeFileSync(join(dir, "manuscript.tex"), "local-new");
	setMtime(join(dir, "manuscript.tex"), 2_000_000_000);
	writeFileSync(join(dir, "ref.bib"), "same");
	writeFileSync(join(dir, "build/out.pdf"), "junk");
	const zip = makeZip({
		"manuscript.tex": "remote-old",
		"ref.bib": "same",
		"remote_only.tex": "r",
	});
	const plan = planPush(dir, zip, ["build/*"], "2026-08-25T14:06:55.997Z");
	assert.deepEqual(plan.new, []);
	assert.deepEqual(plan.updated, ["manuscript.tex"]);
	assert.deepEqual(plan.unchanged, ["ref.bib"]);
	assert.deepEqual(plan.remote_only, ["remote_only.tex"]);
	writeFileSync(join(dir, "manuscript.tex"), "mine");
	setMtime(join(dir, "manuscript.tex"), 1_000_000_000);
	const skipped = planPush(dir, zip, [], "2026-08-25T14:06:55.997Z");
	assert.deepEqual(skipped.skipped, ["manuscript.tex"]);
});

test("localEntry enforces containment for symlinks and refuses non-regular entries", (t) => {
	const dir = withDir(t);
	mkdirSync(join(dir, "docs"));
	writeFileSync(join(dir, "docs", "data.pdf"), "real");
	mkdirSync(join(dir, "figures"));
	symlinkSync(join(dir, "docs", "data.pdf"), join(dir, "figures", "fig.pdf"));
	const zip = makeZip({});
	const plan = planPush(dir, zip);
	assert.ok(plan.new.includes("figures/fig.pdf"));
	assert.ok(plan.new.includes("docs/data.pdf"));
	symlinkSync("/etc/hostname", join(dir, "leak.pdf"));
	assert.throws(
		() => planPush(dir, zip),
		(error: unknown) => error instanceof OverleafSyncError && /outside/.test(error.message),
	);
	rmSync(join(dir, "leak.pdf"));
	symlinkSync(join(dir, "figures", "gone.pdf"), join(dir, "broken.pdf"));
	assert.throws(
		() => planPush(dir, zip),
		(error: unknown) => error instanceof OverleafSyncError && /broken/.test(error.message),
	);
	rmSync(join(dir, "broken.pdf"));
	assert.throws(
		() => localEntry(dir, "docs"),
		(error: unknown) => error instanceof OverleafSyncError && /non-regular file/.test(error.message),
	);
});

test("planPull rejects an outside symlink in the local tree", (t) => {
	const dir = withDir(t);
	symlinkSync("/etc/hostname", join(dir, "secret.txt"));
	assert.throws(
		() => planPull(makeZip({ "secret.txt": "remote" }), dir, "2026-08-25T14:06:55.997Z"),
		(error: unknown) => error instanceof OverleafSyncError && /outside/.test(error.message),
	);
});

test("applyPull rejects directory symlinks that would escape the sync root", (t) => {
	const root = withDir(t);
	const local = join(root, "local");
	const outside = join(root, "outside");
	mkdirSync(local);
	mkdirSync(outside);
	symlinkSync(outside, join(local, "sub"));
	const zip = makeZip({ "sub/escape.tex": "evil" });
	const plan = planPull(zip, local, null);
	assert.deepEqual(plan.new, ["sub/escape.tex"]);
	assert.throws(
		() => applyPull(zip, plan, local),
		(error: unknown) => error instanceof OverleafSyncError && /unsafe path/.test(error.message),
	);
	assert.equal(existsSync(join(outside, "escape.tex")), false);
});

test("applyPull writes legal names beginning with two dots", (t) => {
	const local = withDir(t);
	const zip = makeZip({ "..notes.tex": "ok" });
	const plan = planPull(zip, local, null);
	assert.deepEqual(plan.new, ["..notes.tex"]);
	applyPull(zip, plan, local);
	assert.equal(readFileSync(join(local, "..notes.tex"), "utf8"), "ok");
});

test("parseLastUpdated matches datetime.fromisoformat behavior", () => {
	assert.equal(parseLastUpdated("2026-08-25T14:06:55.997Z"), Date.parse("2026-08-25T14:06:55.997Z") / 1000);
	assert.equal(parseLastUpdated(null), null);
	assert.equal(parseLastUpdated("garbage"), null);
});

test("matchesIgnore uses fnmatch semantics where * also matches slashes", () => {
	assert.equal(matchesIgnore("sample.aux", ["*.aux"]), true);
	assert.equal(matchesIgnore("sub/file.aux", ["*.aux"]), true);
	assert.equal(matchesIgnore("build/out.pdf", ["build/*"]), true);
	assert.equal(matchesIgnore("build", ["build/*"]), false);
	assert.equal(matchesIgnore("a1.tex", ["a?.tex"]), true);
	assert.equal(matchesIgnore("b.tex", ["[ab].tex"]), true);
	assert.equal(matchesIgnore("c.tex", ["[!ab].tex"]), true);
});

class ScriptedUploader implements OverleafUploader {
	readonly calls: Array<[string, string | undefined]>;
	private readonly script: Record<string, Error | undefined>;
	constructor(script: Record<string, Error | undefined>) {
		this.calls = [];
		this.script = script;
	}
	async uploadFile(
		_projectId: string,
		_folderId: string,
		fileName: string,
		_content: Buffer,
		_mimeType: string,
		relativePath?: string,
	): Promise<void> {
		this.calls.push([fileName, relativePath]);
		const outcome = this.script[fileName];
		if (outcome) throw outcome;
	}
}

function planOf(names: string[]): PushPlan {
	return { new: names, updated: [], remote_only: [], skipped: [], unchanged: [] };
}

test("applyPush records partial failures, continues, and aborts remaining files on auth errors", async (t) => {
	const dir = withDir(t);
	for (const name of ["a.tex", "b.tex", "c.tex"]) writeFileSync(join(dir, name), name);
	const partial = new ScriptedUploader({ "b.tex": new OverleafApiError("boom", "server_error", true) });
	const result = await applyPush(partial, "p".repeat(24), planOf(["a.tex", "b.tex", "c.tex"]), dir, "f".repeat(24));
	assert.deepEqual(result.uploaded, ["a.tex", "c.tex"]);
	assert.deepEqual(result.failed, [{ name: "b.tex", error_code: "server_error", retryable: true }]);
	assert.deepEqual(result.remaining, []);
	assert.equal(result.aborted, null);

	const auth = new ScriptedUploader({ "b.tex": new OverleafAuthError("session expired") });
	const aborted = await applyPush(auth, "p".repeat(24), planOf(["a.tex", "b.tex", "c.tex"]), dir, "f".repeat(24));
	assert.deepEqual(aborted.uploaded, ["a.tex"]);
	assert.equal(aborted.aborted, "auth_expired");
	assert.deepEqual(aborted.remaining, ["c.tex"]);
	assert.deepEqual(aborted.failed, [{ name: "b.tex", error_code: "auth_expired", retryable: false }]);

	const missing = new ScriptedUploader({});
	writeFileSync(join(dir, "ok.tex"), "x");
	const second = await applyPush(missing, "p".repeat(24), planOf(["ok.tex", "pipe.md"]), dir, "f".repeat(24));
	assert.deepEqual(second.uploaded, ["ok.tex"]);
	assert.equal(second.failed.length, 1);
	assert.equal(second.failed[0]?.name, "pipe.md");
	assert.equal(second.failed[0]?.error_code, "local");
});

test("applyPush passes nested relative paths and MIME types to the uploader", async (t) => {
	const dir = withDir(t);
	mkdirSync(join(dir, "figures"));
	writeFileSync(join(dir, "figures", "f1.png"), "png");
	writeFileSync(join(dir, "main.tex"), "tex");
	const seen: Array<{ name: string; mime: string; relativePath?: string; bytes: string }> = [];
	const uploader: OverleafUploader = {
		async uploadFile(_projectId, _folderId, fileName, content, mimeType, relativePath) {
			seen.push({ name: fileName, mime: mimeType, relativePath, bytes: content.toString() });
		},
	};
	const result = await applyPush(
		uploader,
		"p".repeat(24),
		planOf(["figures/f1.png", "main.tex"]),
		dir,
		"f".repeat(24),
	);
	assert.deepEqual(result.uploaded, ["figures/f1.png", "main.tex"]);
	assert.deepEqual(seen, [
		{ name: "f1.png", mime: "image/png", relativePath: "figures/f1.png", bytes: "png" },
		{ name: "main.tex", mime: "text/x-tex", relativePath: undefined, bytes: "tex" },
	]);
	assert.equal(mimeFor("ref.bib"), "text/x-bibtex");
	assert.equal(mimeFor("unknown.xyz"), "application/octet-stream");
});
