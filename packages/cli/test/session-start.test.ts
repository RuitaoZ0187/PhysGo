import assert from "node:assert/strict";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { type TestContext, test } from "node:test";
import { openProductSession } from "../src/session-lifecycle.ts";
import { resolveSessionStart } from "../src/session-start.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "session-start-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "local");
	const other = join(root, "other");
	const agentDir = join(root, "agent");
	for (const dir of [cwd, other, agentDir]) mkdirSync(dir);
	const create = (sessionId: string, workspace = cwd) => openProductSession({ cwd: workspace, agentDir, sessionId });
	const start = (request: Parameters<typeof resolveSessionStart>[2]) => resolveSessionStart(cwd, agentDir, request);
	return { cwd, other, agentDir, create, start };
}

test("continue follows the latest valid local session or starts fresh", async (t) => {
	const { other, create, start } = fixture(t);
	const foreign = create("foreign", other);
	assert.deepEqual(await start({ kind: "continue" }), { sessionAction: "new" });
	const latest = create("latest");
	const older = create("older");
	for (const [index, session] of [older, latest, foreign].entries()) {
		session.manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "synthetic history" }],
			timestamp: 1000 + index,
		});
	}
	utimesSync(older.sessionFile, 100, 100);
	utimesSync(latest.sessionFile, 200, 200);
	utimesSync(foreign.sessionFile, 300, 300);
	assert.deepEqual(await start({ kind: "continue" }), { sessionAction: "resume", sessionId: "latest" });
});

test("continue skips header-only and metadata-only starts without hiding their explicit IDs", async (t) => {
	const { create, start } = fixture(t);
	const empty = create("empty");
	const metadata = create("metadata");
	metadata.manager.appendModelChange("test", "test");
	metadata.manager.appendSessionInfo("untouched");
	assert.deepEqual(await start({ kind: "continue" }), { sessionAction: "new" });
	const previous = create("previous");
	previous.manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "continue this conversation" }],
		timestamp: 1000,
	});
	utimesSync(previous.sessionFile, 100, 100);
	utimesSync(metadata.sessionFile, 200, 200);
	utimesSync(empty.sessionFile, 300, 300);
	assert.deepEqual(await start({ kind: "continue" }), { sessionAction: "resume", sessionId: "previous" });
	for (const value of ["empty", "metadata"]) {
		assert.deepEqual(await start({ kind: "id", value }), { sessionAction: "resume", sessionId: value });
	}
});

test("continue keeps a conversation whose first message exceeds the bounded preview", async (t) => {
	const { create, start } = fixture(t);
	create("long").manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "a".repeat(80 * 1024) }],
		timestamp: 1000,
	});
	assert.deepEqual(await start({ kind: "continue" }), { sessionAction: "resume", sessionId: "long" });
});

test("session and fork resolve exact IDs before unique prefixes and match managed paths", async (t) => {
	const { cwd, create, start } = fixture(t);
	const local = create("abc-123");
	create("abc-12345");
	create("xyz-456");
	for (const kind of ["session", "fork"] as const) {
		const expected = (id: string) =>
			kind === "fork" ? { sessionAction: "fork", parentSessionId: id } : { sessionAction: "resume", sessionId: id };
		for (const value of ["abc-123", local.sessionFile, relative(cwd, local.sessionFile)])
			assert.deepEqual(await start({ kind, value }), expected("abc-123"));
		assert.deepEqual(await start({ kind, value: "xyz-" }), expected("xyz-456"));
		await assert.rejects(async () => start({ kind, value: "abc-" }), /ambiguous/i);
		await assert.rejects(async () => start({ kind, value: "missing" }), /not found/i);
	}
});

test("session-id only resumes exact matches and otherwise creates a validated local ID", async (t) => {
	const { create, start } = fixture(t);
	create("alpha.beta_1");
	assert.deepEqual(await start({ kind: "id", value: "alpha.beta_1" }), {
		sessionAction: "resume",
		sessionId: "alpha.beta_1",
	});
	assert.deepEqual(await start({ kind: "id", value: "alpha" }), { sessionAction: "new", sessionId: "alpha" });
	for (const value of ["", " alpha", "alpha\n", "../alpha", "alpha-"])
		await assert.rejects(async () => start({ kind: "id", value }), /invalid session id/i);
});

test("foreign, external, linked and duplicate session files cannot be selected", async (t) => {
	const { cwd, other, create, start } = fixture(t);
	const local = create("only");
	const foreign = create("other", other);
	const external = join(cwd, "external.jsonl");
	copyFileSync(local.sessionFile, external);
	const linked = join(local.sessionDir, "linked.jsonl");
	symlinkSync(local.sessionFile, linked);
	const hard = create("hard");
	linkSync(hard.sessionFile, join(cwd, "hard.jsonl"));
	for (const kind of ["session", "fork"] as const) {
		for (const value of ["", "other", foreign.sessionFile, external, linked, hard.sessionFile, "hard"])
			await assert.rejects(async () => start({ kind, value }));
	}
	copyFileSync(local.sessionFile, join(local.sessionDir, "duplicate.jsonl"));
	create("only-new");
	for (const kind of ["session", "fork", "id"] as const)
		await assert.rejects(async () => start({ kind, value: "only" }), /ambiguous/i);
	await assert.rejects(async () => start({ kind: "session", value: "on" }), /ambiguous/i);
	await assert.rejects(async () => start({ kind: "fork", value: local.sessionFile }));
});

test("linked sessions directories cannot redirect startup", async (t) => {
	const { agentDir, other, start } = fixture(t);
	symlinkSync(other, join(agentDir, "sessions"), "dir");
	await assert.rejects(async () => start({ kind: "continue" }), /symbolic link/i);
	await assert.rejects(async () => start({ kind: "id", value: "new" }), /symbolic link/i);
});

test("valid session identifiers ending in .jsonl stay selectable by id and fork", async (t) => {
	const { create, start } = fixture(t);
	create("report.jsonl");
	assert.deepEqual(await start({ kind: "session", value: "report.jsonl" }), {
		sessionAction: "resume",
		sessionId: "report.jsonl",
	});
	assert.deepEqual(await start({ kind: "fork", value: "report.jsonl" }), {
		sessionAction: "fork",
		parentSessionId: "report.jsonl",
	});
});
