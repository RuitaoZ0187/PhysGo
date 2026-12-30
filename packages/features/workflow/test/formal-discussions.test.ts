import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	appendFormalDiscussionEntry,
	FORMAL_DISCUSSION_STATUSES,
	type FormalDiscussionEntry,
	type FormalDiscussionStatus,
	formalDiscussionSequencePath,
	listFormalDiscussions,
	nextFormalDiscussionId,
	parseFormalDiscussion,
	renderFormalDiscussion,
	resolveFormalDiscussionRef,
} from "../src/engine/discussions/formal.ts";
import { withReadRoots } from "../src/engine/files.ts";

type RenderInput = Parameters<typeof renderFormalDiscussion>[0];

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "formal-discussions-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const phaseDir = "phases/02-energy";
	mkdirSync(join(root, phaseDir), { recursive: true });
	return { root, phaseDir };
}

function write(root: string, relativePath: string, content: string): void {
	const target = join(root, relativePath);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, content);
}

function entry(overrides: Partial<FormalDiscussionEntry> = {}): FormalDiscussionEntry {
	return {
		at: "2026-12-29T00:00:00.000Z",
		actor: "user",
		status: "open",
		summary: "Opening note",
		body: "Some body",
		refs: ["docs/a.md"],
		...overrides,
	};
}

function baseInput(overrides: Partial<RenderInput> = {}): RenderInput {
	return {
		phaseId: "02",
		sequence: 1,
		title: "Energy modeling",
		status: "open",
		summary: "Discuss energy approach",
		createdAt: "2026-12-29T00:00:00.000Z",
		updatedAt: "2026-12-29T01:00:00.000Z",
		refs: ["docs/a.md", "state/state.json"],
		entries: [entry()],
		...overrides,
	};
}

test("formalDiscussionSequencePath formats two-digit paths and rejects invalid values", () => {
	assert.equal(formalDiscussionSequencePath("phases/02-energy", "02", 1), "phases/02-energy/02-01-DISCUSS.md");
	assert.equal(formalDiscussionSequencePath("phases/02-energy/", "02", 99), "phases/02-energy/02-99-DISCUSS.md");
	for (const bad of [0, 100, -1, 1.5, Number.NaN]) {
		assert.throws(() => formalDiscussionSequencePath("phases/02-energy", "02", bad), /sequence/);
	}
	assert.throws(() => formalDiscussionSequencePath("../outside", "02", 1), /phaseDirRelative/);
	assert.throws(() => formalDiscussionSequencePath("phases/02-energy", "bad", 1), /phaseId/);
});

test("resolveFormalDiscussionRef accepts only Discuss ids and ignores Plan ids", () => {
	assert.deepEqual(resolveFormalDiscussionRef("02-01"), { phaseId: "02", id: "02-01", sequence: 1 });
	assert.deepEqual(resolveFormalDiscussionRef("02.1-03"), { phaseId: "02.1", id: "02.1-03", sequence: 3 });
	assert.deepEqual(resolveFormalDiscussionRef("  12-99 \n"), {
		phaseId: "12",
		id: "12-99",
		sequence: 99,
	});
	for (const bad of [
		"",
		"02-00",
		"02-100",
		"2-01",
		"02-1",
		"02-01-PLAN",
		"PLAN 02-01",
		"02-01-DISCUSS.md",
		"02-01 extra",
		"02/01",
	]) {
		assert.equal(resolveFormalDiscussionRef(bad), undefined, bad);
	}
});

test("render and parse round-trip metadata, refs and multi-entry bodies", () => {
	const entries = [
		entry({
			at: "2026-12-29T00:00:00.000Z",
			actor: "user",
			status: "open",
			summary: "Open question",
			body: "Line one\nLine two",
			refs: ["a.md", "b.md"],
		}),
		entry({
			at: "2026-12-29T02:00:00.000Z",
			actor: "agent",
			status: "decided",
			summary: "Resolved",
			body: "",
			refs: [],
		}),
	];
	const content = renderFormalDiscussion(baseInput({ entries }));
	assert.match(content, /^# Discuss 02-01 · Energy modeling\n/);
	assert.match(content, /\n> phase: 02\n/);
	assert.match(content, /\n> status: open\n/);
	assert.match(content, /\n> summary: Discuss energy approach\n/);
	assert.match(content, /\n> created: 2026-12-29T00:00:00\.000Z\n/);
	assert.match(content, /\n> updated: 2026-12-29T01:00:00\.000Z\n/);
	assert.match(content, /\n> refs: docs\/a\.md, state\/state\.json\n/);
	assert.match(content, /\n## Entries\n/);
	assert.match(
		content,
		/\n### 2026-12-29T00:00:00\.000Z · user · open\nSummary: Open question\n- refs: a\.md, b\.md\n\| Line one\n\| Line two\n/,
	);

	const parsed = parseFormalDiscussion(content, { id: "02-01", path: "phases/02-energy/02-01-DISCUSS.md" });
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	const document = parsed.document;
	assert.equal(document.id, "02-01");
	assert.equal(document.phaseId, "02");
	assert.equal(document.sequence, 1);
	assert.equal(document.title, "Energy modeling");
	assert.equal(document.status, "open");
	assert.equal(document.summary, "Discuss energy approach");
	assert.equal(document.createdAt, "2026-12-29T00:00:00.000Z");
	assert.equal(document.updatedAt, "2026-12-29T01:00:00.000Z");
	assert.deepEqual(document.refs, ["docs/a.md", "state/state.json"]);
	assert.deepEqual(document.entries, [
		{
			at: "2026-12-29T00:00:00.000Z",
			actor: "user",
			status: "open",
			summary: "Open question",
			body: "Line one\nLine two",
			refs: ["a.md", "b.md"],
		},
		{
			at: "2026-12-29T02:00:00.000Z",
			actor: "agent",
			status: "decided",
			summary: "Resolved",
			body: "",
			refs: [],
		},
	]);
	assert.equal(document.path, "phases/02-energy/02-01-DISCUSS.md");
	assert.equal(document.content, content);
	assert.equal(renderFormalDiscussion(document), content);

	const withoutRefs = renderFormalDiscussion(baseInput({ refs: [], entries: [entry({ refs: [] })] }));
	assert.doesNotMatch(withoutRefs, /> refs:/);
	const parsedWithoutRefs = parseFormalDiscussion(withoutRefs);
	assert.equal(parsedWithoutRefs.ok, true);
	if (parsedWithoutRefs.ok) assert.deepEqual(parsedWithoutRefs.document.refs, []);
});

test("render and parser reject invalid inputs and malformed documents", () => {
	const valid = renderFormalDiscussion(baseInput());
	assert.equal(FORMAL_DISCUSSION_STATUSES.length, 6);

	assert.throws(() => renderFormalDiscussion(baseInput({ title: "" })), /title/);
	assert.throws(() => renderFormalDiscussion(baseInput({ title: "x".repeat(161) })), /title/);
	assert.throws(() => renderFormalDiscussion(baseInput({ title: "line\nbreak" })), /title/);
	assert.throws(() => renderFormalDiscussion(baseInput({ summary: "s".repeat(801) })), /summary/);
	assert.throws(() => renderFormalDiscussion(baseInput({ summary: "a\nb" })), /summary/);
	assert.throws(() => renderFormalDiscussion(baseInput({ status: "bogus" as FormalDiscussionStatus })), /status/);
	assert.throws(
		() => renderFormalDiscussion(baseInput({ refs: Array.from({ length: 33 }, (_, i) => `r${i}`) })),
		/refs/,
	);
	assert.throws(() => renderFormalDiscussion(baseInput({ refs: ["x".repeat(501)] })), /refs/);
	assert.throws(() => renderFormalDiscussion(baseInput({ refs: ["a\nb"] })), /refs/);
	assert.throws(() => renderFormalDiscussion(baseInput({ refs: ["a\u0000b"] })), /refs/);
	assert.throws(() => renderFormalDiscussion(baseInput({ entries: [entry({ body: "b".repeat(20_001) })] })), /body/);
	assert.throws(() => renderFormalDiscussion(baseInput({ entries: [entry({ actor: "" })] })), /actor/);
	assert.throws(
		() => renderFormalDiscussion(baseInput({ entries: [entry({ status: "bogus" as FormalDiscussionStatus })] })),
		/status/,
	);
	assert.throws(() => renderFormalDiscussion(baseInput({ id: "02-02" })), /id/);

	const fail = (content: string, options?: { id?: string; path?: string }) => {
		const parsed = parseFormalDiscussion(content, options);
		assert.equal(parsed.ok, false, content.slice(0, 80));
		if (!parsed.ok) assert.ok(parsed.error.length > 0);
	};
	fail(valid.replace("> summary: Discuss energy approach\n", ""));
	fail(valid.replace("> status: open\n", "> status: open\n> status: decided\n"));
	fail(valid.replace("> status: open", "> status: bogus"));
	fail(valid.replace("> phase: 02", "> phase: 03"));
	fail(valid.replace("# Discuss 02-01", "# Discuss 09-01"));
	fail(valid, { id: "02-02" });
	fail(valid, { path: "phases/02-energy/02-02-DISCUSS.md" });
	fail(valid.replace("## Entries\n", ""));
	fail(valid.replace("### 2026-12-29T00:00:00.000Z · user · open", "### 2026-12-29T00:00:00.000Z · user"));
	fail(valid.replace("### 2026-12-29T00:00:00.000Z · user · open", "### 2026-12-29T00:00:00.000Z · user · bogus"));
	fail(valid.replace("Summary: Opening note\n", ""));
	fail(valid.replace("Energy modeling", "x".repeat(161)));
	fail(valid.replace("> summary: Discuss energy approach", `> summary: ${"x".repeat(801)}`));
	fail(valid.replace("> summary: Discuss energy approach", "> summary: Discuss\u0000energy"));
	fail("not a discuss document");
});

test("nextFormalDiscussionId starts at 01, ignores PLAN and never reuses deleted numbers", (t) => {
	const { root, phaseDir } = fixture(t);
	const next = () => withReadRoots([root], () => nextFormalDiscussionId(root, "02"));

	write(root, `${phaseDir}/02-01-PLAN.md`, "# Plan 02-01\n");
	assert.deepEqual(next(), {
		id: "02-01",
		sequence: 1,
		path: "phases/02-energy/02-01-DISCUSS.md",
	});

	write(root, `${phaseDir}/02-01-DISCUSS.md`, renderFormalDiscussion(baseInput({ sequence: 1 })));
	assert.equal(next().id, "02-02");

	write(root, `${phaseDir}/02-02-DISCUSS.md`, renderFormalDiscussion(baseInput({ id: "02-02", sequence: 2 })));
	assert.equal(next().id, "02-03");

	unlinkSync(join(root, phaseDir, "02-01-DISCUSS.md"));
	assert.equal(next().id, "02-03");

	write(root, `${phaseDir}/02-03-DISCUSS.md`, renderFormalDiscussion(baseInput({ sequence: 3 })));
	assert.equal(next().id, "02-04");

	const withExplicitDir = withReadRoots([root], () =>
		nextFormalDiscussionId(root, "02", phaseDir, ["archived/02-energy/02-06-DISCUSS.md"]),
	);
	assert.deepEqual(withExplicitDir, {
		id: "02-07",
		sequence: 7,
		path: "phases/02-energy/02-07-DISCUSS.md",
	});

	write(root, `${phaseDir}/02-99-DISCUSS.md`, "dummy\n");
	assert.throws(() => next(), /99/);
});

test("nextFormalDiscussionId scans extraPaths by max sequence and rejects overflow", (t) => {
	const { root, phaseDir } = fixture(t);
	const withExtra = () =>
		withReadRoots([root], () =>
			nextFormalDiscussionId(root, "02", undefined, [
				"archived/02-energy/02-04-DISCUSS.md",
				join(root, "archived/02-energy/02-02-DISCUSS.md"),
				"archived/02-energy/02-05-PLAN.md",
			]),
		);
	assert.deepEqual(withExtra(), {
		id: "02-05",
		sequence: 5,
		path: "phases/02-energy/02-05-DISCUSS.md",
	});

	write(root, `${phaseDir}/02-01-DISCUSS.md`, "dummy\n");
	assert.throws(
		() => withReadRoots([root], () => nextFormalDiscussionId(root, "02", phaseDir, ["archived/02-99-DISCUSS.md"])),
		/99/,
	);
});

test("nextFormalDiscussionId rejects traversal and symlinked phase directories", (t) => {
	const { root, phaseDir } = fixture(t);
	assert.throws(
		() => withReadRoots([root], () => nextFormalDiscussionId(root, "02", "../outside")),
		/phaseDirRelative/,
	);
	assert.throws(
		() =>
			withReadRoots([root], () =>
				nextFormalDiscussionId(root, "02", phaseDir, ["archived/../../outside/02-01-DISCUSS.md"]),
			),
		/traverse|inside/,
	);

	const target = join(root, "real-phase");
	mkdirSync(target);
	symlinkSync(target, join(root, "phases/03-linked"));
	assert.throws(() => withReadRoots([root], () => nextFormalDiscussionId(root, "03")), /symlink|link/);
	assert.throws(
		() => withReadRoots([root], () => nextFormalDiscussionId(root, "03", "phases/03-linked")),
		/symlink|link/,
	);
});

test("listFormalDiscussions returns sorted documents and records corrupt files as warnings", (t) => {
	const { root, phaseDir } = fixture(t);
	const first = renderFormalDiscussion(baseInput({ sequence: 1 }));
	const second = renderFormalDiscussion(baseInput({ id: "02-02", sequence: 2, title: "Second" }));
	write(root, `${phaseDir}/02-02-DISCUSS.md`, second);
	write(root, `${phaseDir}/02-01-DISCUSS.md`, first);
	write(root, `${phaseDir}/02-03-DISCUSS.md`, "# broken\n");
	write(root, `${phaseDir}/02-04-PLAN.md`, "# plan\n");

	const result = withReadRoots([root], () => listFormalDiscussions(root, "02"));
	assert.deepEqual(
		result.documents.map((document) => document.id),
		["02-01", "02-02"],
	);
	assert.equal(result.documents[0].path, "phases/02-energy/02-01-DISCUSS.md");
	assert.equal(result.documents[0].content, first);
	assert.equal(result.documents[1].title, "Second");
	assert.equal(result.warnings.length, 1);
	assert.match(result.warnings[0], /02-03-DISCUSS\.md/);

	const explicit = withReadRoots([root], () => listFormalDiscussions(root, "02", phaseDir));
	assert.deepEqual(
		explicit.documents.map((document) => document.id),
		["02-01", "02-02"],
	);
});

test("listFormalDiscussions warns for missing, ambiguous or unsafe phase directories", (t) => {
	const { root } = fixture(t);
	const missing = withReadRoots([root], () => listFormalDiscussions(root, "07"));
	assert.deepEqual(missing.documents, []);
	assert.ok(missing.warnings.length > 0);

	mkdirSync(join(root, "phases/02-other"));
	const ambiguous = withReadRoots([root], () => listFormalDiscussions(root, "02"));
	assert.deepEqual(ambiguous.documents, []);
	assert.match(ambiguous.warnings.join("\n"), /multiple/);

	const traversal = withReadRoots([root], () => listFormalDiscussions(root, "02", "../outside"));
	assert.deepEqual(traversal.documents, []);
	assert.match(traversal.warnings.join("\n"), /phaseDirRelative/);
});

test("listFormalDiscussions refuses symlinked records and phase directories", (t) => {
	const { root, phaseDir } = fixture(t);
	const valid = renderFormalDiscussion(baseInput({ sequence: 1 }));
	const outside = join(root, "outside.md");
	writeFileSync(outside, renderFormalDiscussion(baseInput({ id: "02-02", sequence: 2, title: "Outside" })));
	write(root, `${phaseDir}/02-01-DISCUSS.md`, valid);
	symlinkSync(outside, join(root, phaseDir, "02-02-DISCUSS.md"));

	const result = withReadRoots([root], () => listFormalDiscussions(root, "02"));
	assert.deepEqual(
		result.documents.map((document) => document.id),
		["02-01"],
	);
	assert.equal(result.warnings.length, 1);
	assert.match(result.warnings[0], /symbolic link/i);

	const real = join(root, "real-phase");
	mkdirSync(real);
	symlinkSync(real, join(root, "phases/05-linked"));
	const linked = withReadRoots([root], () => listFormalDiscussions(root, "05"));
	assert.deepEqual(linked.documents, []);
	assert.ok(linked.warnings.length > 0);
});

test("appendFormalDiscussionEntry preserves prior summary and entries and updates updatedAt", () => {
	const original = baseInput({
		refs: ["docs/original.md"],
		entries: [
			entry({
				at: "2026-12-29T00:00:00.000Z",
				summary: "First",
				body: "first body",
				refs: ["a.md"],
			}),
			entry({
				at: "2026-12-29T01:00:00.000Z",
				status: "decided",
				summary: "Second",
				body: "second body",
				refs: ["b.md"],
			}),
		],
	});
	const parsed = parseFormalDiscussion(renderFormalDiscussion(original), {
		path: "phases/02-energy/02-01-DISCUSS.md",
	});
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;

	const added = entry({
		at: "2026-12-29T03:00:00.000Z",
		status: "open",
		summary: "Third",
		body: "third body",
		refs: ["c.md"],
	});
	const appended = appendFormalDiscussionEntry(parsed.document, added);
	assert.equal(appended.summary, original.summary);
	assert.equal(appended.status, original.status);
	assert.equal(appended.createdAt, original.createdAt);
	assert.equal(appended.updatedAt, added.at);
	assert.equal(appended.entries.length, 3);
	assert.deepEqual(appended.entries.slice(0, 2), parsed.document.entries);
	assert.deepEqual(appended.entries[2], added);
	assert.deepEqual(appended.refs, ["docs/original.md"]);
	assert.match(appended.content, /Summary: First/);
	assert.match(appended.content, /\| third body/);
	assert.equal((appended.content.match(/^### /gm) ?? []).length, 3);
	const reparsed = parseFormalDiscussion(appended.content, { path: appended.path });
	assert.equal(reparsed.ok, true);
	if (reparsed.ok) assert.equal(reparsed.document.content, appended.content);
});

test("appendFormalDiscussionEntry applies optional status/summary and entry status/refs updates", () => {
	const parsed = parseFormalDiscussion(renderFormalDiscussion(baseInput()), {
		path: "phases/02-energy/02-01-DISCUSS.md",
	});
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;

	const added = entry({
		at: "2026-12-29T04:00:00.000Z",
		status: "reopened",
		summary: "Reopened",
		body: "revisit",
		refs: ["new.md"],
	});
	const appended = appendFormalDiscussionEntry(parsed.document, added, {
		status: "reopened",
		summary: "Updated summary",
	});
	assert.equal(appended.status, "reopened");
	assert.equal(appended.summary, "Updated summary");
	assert.equal(appended.updatedAt, added.at);
	assert.equal(appended.title, "Energy modeling");
	assert.equal(appended.entries[0].summary, "Opening note");
	assert.equal(appended.entries[0].status, "open");
	assert.equal(appended.entries[1].status, "reopened");
	assert.deepEqual(appended.entries[1].refs, ["new.md"]);

	const baseEntry = entry({ at: "2026-12-29T05:00:00.000Z", summary: "No status" });
	const withoutStatus: FormalDiscussionEntry = {
		at: baseEntry.at,
		actor: baseEntry.actor,
		summary: baseEntry.summary,
		body: baseEntry.body,
		refs: baseEntry.refs,
	};
	const inherited = appendFormalDiscussionEntry(parsed.document, withoutStatus);
	assert.equal(inherited.status, "open");
	assert.equal(inherited.entries[1].status, "open");
	assert.equal(inherited.updatedAt, "2026-12-29T05:00:00.000Z");

	assert.throws(() => appendFormalDiscussionEntry(parsed.document, entry({ body: "x".repeat(20_001) })), /body/);
	assert.throws(
		() =>
			appendFormalDiscussionEntry(parsed.document, entry(), {
				status: "bogus" as FormalDiscussionStatus,
			}),
		/status/,
	);
});

test("discussion body with markdown headings/ref-like lines and refs with commas round-trip safely", () => {
	const trickyBody = "## Background\n### Notes\n- refs: spoofed\nactual text";
	const refsWithComma = ["docs/a,b.md", 'docs/quote"name.md'];
	const content = renderFormalDiscussion(
		baseInput({
			refs: refsWithComma,
			entries: [entry({ body: trickyBody, refs: refsWithComma, summary: "Tricky summary" })],
		}),
	);
	const parsed = parseFormalDiscussion(content, { id: "02-01" });
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	assert.equal(parsed.document.entries.length, 1);
	assert.equal(parsed.document.entries[0]!.body, trickyBody);
	assert.deepEqual(parsed.document.entries[0]!.refs, refsWithComma);
	assert.deepEqual(parsed.document.refs, refsWithComma);
	assert.equal(renderFormalDiscussion(parsed.document), content);
	assert.equal((content.match(/^### /gm) ?? []).length, 1);
});
