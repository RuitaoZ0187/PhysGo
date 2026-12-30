import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { previewDirtyClear } from "../src/host/repository-dirty.ts";

const source = {
	schema_version: 1,
	session: { revision: 4, dirty: true, last_saved_revision: 2, annotation: "scientific state" },
	plans: {
		"01-01": {
			assessment: {
				status: "pass",
				source: "mechanical",
				evidence: ["work/fit.md"],
				updated_at: "2026-12-27",
				stale: true,
			},
			acceptance: { accepted_by_user: true, accepted_at: "2026-12-25T00:00:00Z" },
		},
	},
	phase_acceptance: { accepted_by_user: false },
	extra: { history: ["keep"], note: "旧判定", big: "to replace in test" },
};
const serialized = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

test("preview clears only session fields, advances both counters and preserves file bytes", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "repository-dirty-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "status.json");
	const input = serialized(source).replace('"to replace in test"', "900719925474099312345").replaceAll("\n", "\r\n");
	writeFileSync(path, input);
	const expected = input
		.replace('"dirty": true', '"dirty": false')
		.replace('"revision": 4', '"revision": 5')
		.replace('"last_saved_revision": 2', '"last_saved_revision": 3');
	assert.deepEqual(previewDirtyClear(readFileSync(path, "utf8"), "01", 4), {
		after: expected,
		revision: 5,
		lastSavedRevision: 3,
	});
	assert.deepEqual(readFileSync(path), Buffer.from(input));
});

test("legacy omitted revision starts at zero and a clean status still advances both counters", () => {
	const old = {
		schema_version: 1,
		plans: {},
		phase_acceptance: { accepted_by_user: false, accepted_at: null },
		session: { dirty: false, last_saved_revision: 5 },
	};
	const preview = previewDirtyClear(serialized(old), "1", 0);
	assert.equal(
		preview.after,
		serialized({ ...old, session: { ...old.session, last_saved_revision: 6, revision: 1 } }),
	);
	assert.equal(preview.revision, 1);
	assert.equal(preview.lastSavedRevision, 6);
});

test("preview refuses archive, revision drift, duplicate keys and malformed phase status", () => {
	for (const value of [
		{ ...source, schema_version: 2 },
		{ ...source, archived: true },
		{ ...source, archive: { package_id: "prior" } },
		{ ...source, plans: [] },
		{ ...source, plans: { "02-01": {} } },
		{ ...source, plans: { "01-01": {}, "1-1": {} } },
		{ ...source, session: { ...source.session, dirty: "true" } },
		{ ...source, session: { ...source.session, last_saved_revision: -1 } },
		{ ...source, session: { ...source.session, last_saved_revision: Number.MAX_SAFE_INTEGER } },
		{ ...source, phase_acceptance: { accepted_by_user: "no" } },
		{ ...source, plans: { "01-01": { assessment: { status: "pass" } } } },
	])
		assert.throws(() => previewDirtyClear(serialized(value), "01", 4));
	for (const invalid of [
		serialized(source).replace('"revision": 4', '"revision": 4.0'),
		serialized(source).replace('"dirty": true', '"dirty": true, "d\\u0069rty": false'),
		serialized(source).replace('"history": [', '"history": [], "history": ['),
		"invalid",
	])
		assert.throws(() => previewDirtyClear(invalid, "01", 4));
	assert.throws(() => previewDirtyClear(serialized(source), "02", 4));
	assert.throws(() => previewDirtyClear(serialized(source), "01", 3), /revision/i);
	assert.throws(() => previewDirtyClear(serialized(source), "01", -1), /revision/i);
});
