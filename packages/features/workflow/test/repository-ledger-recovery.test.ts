import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withReadRoots } from "../src/engine/files.ts";
import { sha256Hex } from "../src/engine/storage/index.ts";
import { inspectPendingSave } from "../src/host/repository-pending.ts";
import { repositoryT6 } from "../src/host/repository-t6.ts";

test("A new deficiency ledger must match approved bytes, and pending receipts never authorize replay", (t) => {
	const root = mkdtempSync(join(tmpdir(), "ledger-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const base = join(root, "PhysGo");
	const phase = "01-demo";
	const backup = join(base, ".save-backups");
	mkdirSync(backup, { recursive: true });
	mkdirSync(join(base, "phases", phase), { recursive: true });
	writeFileSync(
		join(base, "phases", phase, ".physgo-status.json"),
		JSON.stringify({ session: { dirty: true, revision: 3 } }),
	);
	const after = "# DEFICIENCIES\n";
	const file = "DEFICIENCIES.md";
	const contentHash = sha256Hex("sample");
	const opId = `sc-${contentHash.slice(0, 32)}`;
	const receipt = (path: string, phase?: string) => {
		const marker = JSON.stringify({
			kind: "save_content_operation_receipt",
			phase,
			contentHash,
			opId,
			expectedRevision: 3,
			previewDigest: sha256Hex("preview"),
			entries: [{ file: path, before: null, after: sha256Hex(after) }],
		});
		for (const name of ["pending.json", `${opId}.json`]) writeFileSync(join(backup, name), marker);
	};
	receipt(file);
	const inspect = () => withReadRoots([root], () => inspectPendingSave(base, phase));
	const readback = () =>
		withReadRoots([root], () =>
			repositoryT6(root, [], { allowRoot: () => true, expected: [{ file, before: null, after }] }),
		);
	assert.equal(readback().complete, false);
	assert.equal(inspect()?.reason, "no_changes_observed");
	writeFileSync(join(base, file), after);
	assert.equal(readback().complete, true);
	assert.equal(inspect()?.reason, "writes_match_but_unverified");
	assert.equal(inspect()?.requiresReview, true);
	receipt(file, "02");
	assert.equal(inspect()?.reason, "unverified_receipt");
	receipt(file, "01");
	assert.equal(inspect()?.reason, "writes_match_but_unverified");
	const target = join(backup, `${opId}.json`);
	const other = JSON.parse(readFileSync(target, "utf8"));
	writeFileSync(target, JSON.stringify({ ...other, phase: "02" }));
	assert.equal(inspect()?.reason, "unverified_receipt");
	receipt(file);
	writeFileSync(join(base, file), "modified");
	assert.equal(readback().complete, false);
	assert.equal(inspect()?.reason, "partial_or_conflicting_changes");
	for (const path of ["../DEFICIENCIES.md", "STATE.md", "other.md"]) {
		receipt(path);
		assert.equal(inspect()?.reason, "unverified_receipt");
	}
});
