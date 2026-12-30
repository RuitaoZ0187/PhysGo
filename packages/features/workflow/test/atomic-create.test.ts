import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { withReadRoots, withWriteAccess } from "../src/engine/files.ts";
import { writeFileAtomic } from "../src/engine/storage/index.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "workflow-atomic-create-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const binding = {
		projectRoot: root,
		sessionId: "test-session",
		toolCallId: "test-call",
		digest: "test-digest",
		assertActive() {},
		unchanged: () => true,
	};
	const write = (name: string, contents: string | Uint8Array, createOnly = true) =>
		withReadRoots([root], () =>
			withWriteAccess(binding, () => writeFileAtomic(join(root, name), contents, { createOnly })),
		);
	return { root, write };
}

test("atomic create publishes exact bytes once and cleans staging on a conflict", (t) => {
	const { root, write } = fixture(t);
	const body = Buffer.from(`\uFEFF# Synthetic attachment\r\n${"科学记录\r\n".repeat(25_000)}`);
	const target = join(root, "artifact.md");
	write("artifact.md", body);
	assert.deepEqual(readFileSync(target), body);
	assert.equal(statSync(target).nlink, 1);
	assert.throws(() => write("artifact.md", "replacement"), { code: "CONFLICT" });
	assert.deepEqual(readFileSync(target), body);
	assert.deepEqual(readdirSync(root), ["artifact.md"]);

	write("artifact.md", "replacement", false);
	assert.equal(readFileSync(target, "utf8"), "replacement");
	assert.deepEqual(readdirSync(root), ["artifact.md"]);
});

test("atomic create refuses a symlink and respects the existing write authorization", (t) => {
	const { root, write } = fixture(t);
	const unrelated = join(root, "unrelated.md");
	writeFileSync(unrelated, "original");
	symlinkSync(unrelated, join(root, "alias.md"));
	assert.throws(() => write("alias.md", "replacement"));
	assert.equal(readFileSync(unrelated, "utf8"), "original");
	assert.throws(() =>
		withReadRoots([root], () => writeFileAtomic(join(root, "ungranted.md"), "test", { createOnly: true })),
	);
	assert.deepEqual(readdirSync(root).sort(), ["alias.md", "unrelated.md"]);
});
