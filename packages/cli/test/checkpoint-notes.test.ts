import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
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
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import {
	buildCheckpointNote,
	checkpointNotesSignature,
	commitCheckpointNote,
	prepareCheckpointNote,
	readCheckpointNotes,
	stalePreparedCheckpointNotes,
	summarizeCheckpointNotes,
} from "../src/checkpoint-notes.ts";
import { collectSaveWorkSnapshot } from "../src/save-work-snapshot.ts";

function root(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "checkpoint-notes-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const agentDir = join(dir, "agent");
	const workspace = join(dir, "workspace");
	mkdirSync(agentDir);
	mkdirSync(workspace);
	return { dir, agentDir, workspace, sessionId: "session-notes-1" };
}

function entry(id: string, parentId: string | null, timestamp: number, message: Record<string, unknown>) {
	return { id, parentId, timestamp, type: "message", message };
}

function snapshotManager(entries: readonly unknown[]) {
	return {
		getEntries: () => entries as unknown[],
		getBranch: () => entries as unknown[],
		getLeafId: () => (entries.at(-1) as { id?: string } | undefined)?.id ?? null,
		getSessionId: () => "session-notes-1",
	};
}

function branch() {
	return [
		entry("e1", null, 1, { role: "user", content: "Read the calibration note and save evidence." }),
		entry("e2", "e1", 2, {
			role: "assistant",
			content: [
				{ type: "toolCall", name: "read", arguments: { path: "work/calibration/note.md" } },
				{ type: "text", text: "Found https://example.invalid/calibration and arXiv:2401.12345." },
			],
		}),
		entry("e3", "e2", 3, {
			role: "toolResult",
			content: "Calibration output ready at work/calibration/out.csv",
		}),
		entry("e4", "e3", 4, {
			role: "user",
			content: "撤回早期双峰结论，暂不再作为证据，改为待核实。",
		}),
	];
}

test("checkpoint note is a bounded, derived, anchor-associated reference for the current raw range", () => {
	const note = buildCheckpointNote("session-a", branch(), {
		branchLeafId: "e4",
		model: { provider: "faux", id: "model-a" },
		now: 100,
	});
	assert.equal(note.kind, "working_checkpoint_reference_note");
	assert.equal(note.derived, true);
	assert.equal(note.notEvidence, true);
	assert.equal(note.notAuthorization, true);
	assert.equal(note.status, "prepared");
	assert.equal(note.range.firstEntryId, "e1");
	assert.equal(note.range.lastEntryId, "e4");
	assert.equal(note.range.entryCount, 4);
	assert.deepEqual(note.range.entryIds, ["e1", "e2", "e3", "e4"]);
	assert.match(note.range.rawDigest, /^[0-9a-f]{64}$/);
	assert.equal(note.counts.messages, 4);
	assert.equal(note.counts.user, 2);
	assert.equal(note.counts.assistant, 1);
	assert.equal(note.counts.toolCalls, 1);
	assert.equal(note.counts.toolResults, 1);
	assert.deepEqual(note.files, ["work/calibration/note.md"]);
	assert.equal(note.corrections.length, 1);
	assert.equal(note.corrections[0]?.entryId, "e4");
	assert.equal(note.corrections[0]?.kind, "withdrawal");
	assert.match(note.corrections[0]?.text ?? "", /撤回早期双峰结论/);
	assert.ok(note.evidence.some((item) => item.kind === "url" && item.value.includes("example.invalid")));
	assert.ok(note.evidence.some((item) => item.kind === "arxiv" && item.value === "arXiv:2401.12345"));
	assert.match(note.text, /^\s*\[Working Checkpoint reference note/);
	assert.ok(note.text.length <= 2400);
	assert.equal(note.noteTokens, Math.ceil(note.text.length / 4));
});

test("checkpoint note range starts after the previous compaction and records its base checkpoint", () => {
	const compaction = {
		id: "c1",
		parentId: "e0",
		timestamp: 50,
		type: "compaction",
		summary: "prior",
		details: { kind: "working_checkpoint", checkpointId: "cp-prior" },
	};
	const note = buildCheckpointNote(
		"session-b",
		[entry("e0", null, 1, { role: "user", content: "old" }), compaction, ...branch().map((e) => ({ ...e }))],
		{ branchLeafId: "e4", now: 100 },
	);
	assert.equal(note.baseCheckpointId, "cp-prior");
	assert.equal(note.range.firstEntryId, "e1");
	assert.equal(note.range.entryIds.includes("e0"), false);
	assert.equal(note.counts.messages, 4);
});

test("prepare/commit lifecycle keeps prepared notes invalid until the kernel commits", (t) => {
	const { agentDir, sessionId } = root(t);
	const first = prepareCheckpointNote({ agentDir, sessionId, branch: branch(), branchLeafId: "e4", now: 100 });
	assert.equal(first.ok, true);
	assert.equal(first.note?.status, "prepared");
	const same = prepareCheckpointNote({ agentDir, sessionId, branch: branch(), branchLeafId: "e4", now: 200 });
	assert.equal(same.ok, true);
	assert.equal(same.note?.id, first.note?.id);
	assert.equal(same.note?.status, "prepared");
	const committed = commitCheckpointNote({
		agentDir,
		sessionId,
		noteId: first.note!.id,
		checkpointId: "cp-1",
		now: 300,
	});
	assert.equal(committed.ok, true);
	assert.equal(committed.note?.status, "committed");
	assert.equal(committed.note?.checkpointId, "cp-1");
	const read = readCheckpointNotes(agentDir, sessionId);
	assert.equal(read.corrupt, false);
	assert.equal(read.notes.length, 1);
	assert.equal(read.notes[0]?.status, "committed");
	assert.equal(lstatSync(join(agentDir, "physgo", "checkpoint-notes", `${sessionId}.json`)).mode & 0o777, 0o600);
	const summary = summarizeCheckpointNotes(agentDir, sessionId);
	assert.equal(summary.committed, 1);
	assert.equal(summary.prepared, 0);
	assert.equal(summary.latestCommitted?.checkpointId, "cp-1");
	assert.ok(checkpointNotesSignature(agentDir, sessionId).length > 0);
});

test("a withdrawal arriving after background preparation creates a corrected note and stales the prepared one", (t) => {
	const { agentDir, sessionId } = root(t);
	const before = prepareCheckpointNote({
		agentDir,
		sessionId,
		branch: branch().slice(0, 3),
		branchLeafId: "e3",
		now: 100,
	});
	assert.equal(before.ok, true);
	const laterBranch = branch();
	const after = prepareCheckpointNote({ agentDir, sessionId, branch: laterBranch, branchLeafId: "e4", now: 200 });
	assert.equal(after.ok, true);
	assert.notEqual(after.note?.id, before.note?.id);
	assert.equal(after.note?.status, "prepared");
	assert.match(after.note?.corrections[0]?.text ?? "", /撤回/);
	const read = readCheckpointNotes(agentDir, sessionId);
	const old = read.notes.find((note) => note.id === before.note?.id);
	assert.equal(old?.status, "stale");
	assert.equal(old?.corrections.length, 0);
	const commit = commitCheckpointNote({ agentDir, sessionId, noteId: after.note!.id, checkpointId: "cp-2", now: 300 });
	assert.equal(commit.ok, true);
	assert.equal(
		readCheckpointNotes(agentDir, sessionId).notes.find((n) => n.id === after.note?.id)?.status,
		"committed",
	);
});

test("corrupt/missing note files are reported, backed up before replacement and never block raw state", (t) => {
	const { agentDir, workspace, sessionId } = root(t);
	const invalid = readCheckpointNotes(agentDir, sessionId);
	assert.equal(invalid.corrupt, false);
	assert.equal(invalid.exists, false);
	const dir = join(agentDir, "physgo", "checkpoint-notes");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${sessionId}.json`);
	writeFileSync(path, "{not-json", { mode: 0o600 });
	const corrupt = readCheckpointNotes(agentDir, sessionId);
	assert.equal(corrupt.corrupt, true);
	assert.match(corrupt.warnings.join("\n"), /corrupt JSON/);
	const summary = summarizeCheckpointNotes(agentDir, sessionId);
	assert.equal(summary.corrupt, true);
	assert.equal(summary.available, false);
	const prepared = prepareCheckpointNote({ agentDir, sessionId, branch: branch(), branchLeafId: "e4", now: 100 });
	assert.equal(prepared.ok, true);
	const backups = readCheckpointNotes(agentDir, sessionId);
	assert.equal(backups.corrupt, false);
	assert.equal(backups.notes.length, 1);
	const files = readFileSync(join(dir, `${sessionId}.json`), "utf8");
	assert.ok(files.includes(prepared.note!.id));
	const snapshot = collectSaveWorkSnapshot({
		agentDir,
		workspace,
		projectRoot: workspace,
		sessionId,
		sessionManager: snapshotManager(branch()),
	});
	assert.equal(snapshot.uncompressed, true);
	assert.equal(snapshot.complete, true);
	assert.equal(snapshot.workingCheckpointNotes.status, "available");
	assert.equal(snapshot.workingCheckpointNotes.prepared.length, 1);
	assert.equal(snapshot.workingCheckpointNotes.committed.length, 0);
	const stale = stalePreparedCheckpointNotes({ agentDir, sessionId, now: 300 });
	assert.equal(stale.count, 1);
	assert.equal(readCheckpointNotes(agentDir, sessionId).notes[0]?.status, "stale");
});

test("snapshot marks corrupt notes as needing recheck while retaining uncompressed raw entries", (t) => {
	const { agentDir, workspace, sessionId } = root(t);
	const dir = join(agentDir, "physgo", "checkpoint-notes");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${sessionId}.json`), "[]", { mode: 0o600 });
	const snapshot = collectSaveWorkSnapshot({
		agentDir,
		workspace,
		projectRoot: workspace,
		sessionId,
		sessionManager: snapshotManager(branch()),
	});
	assert.equal(snapshot.workingCheckpointNotes.status, "corrupt");
	assert.equal(snapshot.workingCheckpointNotes.recheckRange, true);
	assert.equal(snapshot.complete, false);
	assert.equal(snapshot.uncompressed, true);
	assert.ok(JSON.stringify(snapshot.main.entries).includes("撤回早期双峰结论"));
	assert.match(snapshot.warnings.join("\n"), /checkpoint notes/);
});

test("note store rejects symlinked storage and unsafe session ids without touching project paths", (t) => {
	const { dir, agentDir, workspace, sessionId } = root(t);
	const outside = join(dir, "outside");
	mkdirSync(outside);
	symlinkSync(outside, join(agentDir, "physgo"));
	const unsafe = prepareCheckpointNote({ agentDir, sessionId, branch: branch(), branchLeafId: "e4" });
	assert.equal(unsafe.ok, false);
	assert.ok(unsafe.error);
	assert.equal(readCheckpointNotes(agentDir, sessionId).corrupt, true);
	const badId = prepareCheckpointNote({ agentDir, sessionId: "../escape", branch: branch(), branchLeafId: "e4" });
	assert.equal(badId.ok, false);
	assert.equal(lstatSync(join(agentDir, "physgo")).isSymbolicLink(), true);
	assert.throws(() => buildCheckpointNote("../escape", branch()));
	// No project file is written by note operations.
	assert.deepEqual(readdirSync(workspace), []);
	assert.deepEqual(readdirSync(outside), []);
});

test("same-length different raw content changes rawDigest/id and note compaction count is real", () => {
	const a = branch().map((entry) => ({ ...entry }));
	a[0] = { ...a[0]!, message: { role: "user", content: "AAAA" } };
	const b = branch().map((entry) => ({ ...entry }));
	b[0] = { ...b[0]!, message: { role: "user", content: "BBBB" } };
	const noteA = buildCheckpointNote("session-digest", a, { branchLeafId: "e4", now: 1 });
	const noteB = buildCheckpointNote("session-digest", b, { branchLeafId: "e4", now: 1 });
	assert.notEqual(noteA.range.rawDigest, noteB.range.rawDigest);
	assert.notEqual(noteA.id, noteB.id);
	const compaction = {
		id: "c1",
		parentId: "e0",
		timestamp: 50,
		type: "compaction",
		summary: "prior",
		details: { kind: "working_checkpoint", checkpointId: "cp-prior" },
	};
	const withCompaction = buildCheckpointNote("session-digest", [compaction, ...branch()], { branchLeafId: "e4" });
	assert.equal(withCompaction.counts.compactions, 1);
	assert.equal(withCompaction.baseCheckpointId, "cp-prior");
});

test("note references accept only explicit Discuss quotes and partial corruption is backed up", (t) => {
	const { agentDir, sessionId } = root(t);
	const entries = [
		{
			id: "e1",
			parentId: null,
			timestamp: 1,
			type: "custom_message",
			customType: "subagent-discuss-message",
			content: "EXPLICIT_DISCUSS_QUOTE",
		},
		{
			id: "e2",
			parentId: "e1",
			timestamp: 2,
			type: "custom_message",
			customType: "background-job",
			content: "BACKGROUND_NON_DISCUSS_SECRET",
		},
	];
	const note = buildCheckpointNote(sessionId, entries, { branchLeafId: "e2" });
	assert.equal(note.references.length, 1);
	assert.match(note.references[0]!.text, /EXPLICIT_DISCUSS_QUOTE/);
	assert.doesNotMatch(JSON.stringify(note), /BACKGROUND_NON_DISCUSS_SECRET/);
	const prepared = prepareCheckpointNote({ agentDir, sessionId, branch: entries, branchLeafId: "e2", now: 100 });
	assert.equal(prepared.ok, true);
	const path = join(agentDir, "physgo", "checkpoint-notes", `${sessionId}.json`);
	const parsed = JSON.parse(readFileSync(path, "utf8")) as { notes: unknown[] };
	parsed.notes.push({ invalid: true });
	writeFileSync(path, JSON.stringify(parsed), { mode: 0o600 });
	const partial = readCheckpointNotes(agentDir, sessionId);
	assert.equal(partial.corrupt, true);
	assert.equal(partial.notes.length, 1);
	assert.match(partial.warnings.join("\n"), /invalid note entry/);
	const rewritten = prepareCheckpointNote({ agentDir, sessionId, branch: entries, branchLeafId: "e2", now: 200 });
	assert.equal(rewritten.ok, true);
	assert.equal(readCheckpointNotes(agentDir, sessionId).corrupt, false);
	assert.ok(readdirSync(join(agentDir, "physgo", "checkpoint-notes")).some((name) => name.includes(".corrupt-")));
});

test("a compaction entry without a committed note is flagged as a recheck range", (t) => {
	const { agentDir, workspace, sessionId } = root(t);
	const compaction = {
		id: "c1",
		parentId: "e4",
		timestamp: 50,
		type: "compaction",
		summary: "checkpoint",
		details: { kind: "working_checkpoint", checkpointId: "cp-missing", workingCheckpointNoteId: "cn-missing" },
	};
	const entries = [...branch(), compaction];
	const snapshot = collectSaveWorkSnapshot({
		agentDir,
		workspace,
		projectRoot: workspace,
		sessionId,
		sessionManager: snapshotManager(entries),
	});
	assert.equal(snapshot.complete, false);
	assert.equal(snapshot.uncompressed, true);
	assert.equal(snapshot.workingCheckpointNotes.status, "missing");
	assert.equal(snapshot.workingCheckpointNotes.recheckRange, true);
	assert.equal(snapshot.workingCheckpointNotes.recheckRanges.length, 1);
	assert.equal((snapshot.workingCheckpointNotes.recheckRanges[0] as { noteId?: string }).noteId, "cn-missing");
});

test("snapshot accepts only checksum-verified current-session checkpoints and flags tamper as incomplete", (t) => {
	const { agentDir, workspace, sessionId } = root(t);
	const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
	const panelKey = sha(JSON.stringify([workspace, sessionId]));
	const panelDir = join(agentDir, "physgo", "subagents", "panels", panelKey);
	mkdirSync(panelDir, { recursive: true });
	writeFileSync(
		join(panelDir, "worker-1.json"),
		JSON.stringify({
			version: 1,
			key: panelKey,
			alias: "worker-1",
			anchor: null,
			role: "worker",
			task: "snapshot task",
			taskMode: "evidence",
			contextMode: "clean",
			route: { provider: "faux", model: "faux-1", thinking: "off" },
			createdAt: 1,
			parentSessionId: sessionId,
		}),
	);
	const checkpoints = join(agentDir, "physgo", "subagents", "checkpoints");
	mkdirSync(checkpoints, { recursive: true });
	const key = sha(JSON.stringify([resolve(workspace), sessionId, "worker-1"]));
	const binding = JSON.stringify(["v1", key, "worker", "evidence", "clean", "snapshot task", "faux", "faux-1", "off"]);
	const data = Buffer.from(JSON.stringify([{ type: "session", cwd: workspace }, { marker: "VERIFIED_CHILD" }]));
	const checksum = sha(Buffer.concat([Buffer.from(binding), data]));
	const path = join(checkpoints, `${key}.session`);
	writeFileSync(path, Buffer.concat([Buffer.from(checksum), data]));
	const manager = snapshotManager(branch());
	const good = collectSaveWorkSnapshot({
		agentDir,
		workspace,
		projectRoot: workspace,
		sessionId,
		sessionManager: manager,
	});
	assert.equal(good.complete, true);
	assert.equal(good.uncompressed, true);
	assert.equal(good.subagents.checkpoints.length, 1);
	assert.match(JSON.stringify(good), /VERIFIED_CHILD/);
	const tampered = Buffer.from(data);
	tampered[tampered.length - 1] = 0x21;
	writeFileSync(path, Buffer.concat([Buffer.from(checksum), tampered]));
	const bad = collectSaveWorkSnapshot({
		agentDir,
		workspace,
		projectRoot: workspace,
		sessionId,
		sessionManager: manager,
	});
	assert.equal(bad.complete, false);
	assert.equal(bad.uncompressed, true);
	assert.equal(bad.subagents.checkpoints.length, 0);
	assert.match(bad.warnings.join("\n"), /checksum mismatch/i);
	assert.equal(JSON.stringify(bad).includes("VERIFIED_CHILD"), false);
});
