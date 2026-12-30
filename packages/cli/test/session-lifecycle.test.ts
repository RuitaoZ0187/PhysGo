import assert from "node:assert/strict";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { listWorkspaceSessions } from "../src/session-browser.ts";
import {
	openProductSession,
	openSessionManagerForAction,
	removeCandidateSessionFile,
} from "../src/session-lifecycle.ts";

interface Fixture {
	readonly base: string;
	readonly workspaceA: string;
	readonly workspaceB: string;
	readonly agentDir: string;
}

const TEST_ROOT = fileURLToPath(new URL(`../../../.tmp/cli-session-lifecycle-tests-${process.pid}/`, import.meta.url));

after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

function makeFixture(): Fixture {
	mkdirSync(TEST_ROOT, { recursive: true });
	const base = mkdtempSync(join(TEST_ROOT, "session-lifecycle-"));
	const workspaceA = join(base, "workspace-a");
	const workspaceB = join(base, "workspace-b");
	const agentDir = join(base, "agent");
	for (const dir of [workspaceA, workspaceB, agentDir]) mkdirSync(dir, { recursive: true });
	return { base, workspaceA, workspaceB, agentDir };
}

function appendUserMessage(manager: SessionManager, text: string): void {
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text }],
		timestamp: Date.now(),
	});
}

function readLines(file: string): string[] {
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.length > 0);
}

function readHeader(file: string): Record<string, unknown> {
	const first = readLines(file)[0];
	assert.ok(first);
	const parsed = JSON.parse(first) as Record<string, unknown>;
	assert.equal(parsed.type, "session");
	return parsed;
}

test("new persists an isolated session under explicit agentDir/sessions", () => {
	const fx = makeFixture();
	try {
		const sessionsDir = join(fx.agentDir, "sessions");
		const result = openSessionManagerForAction({
			cwd: fx.workspaceA,
			agentDir: fx.agentDir,
			action: "new",
		});
		assert.equal(result.action, "new");
		assert.equal(result.cwd, fx.workspaceA);
		assert.equal(result.agentDir, fx.agentDir);
		assert.equal(result.sessionDir, sessionsDir);
		assert.equal(result.manager.isPersisted(), true);
		assert.equal(result.manager.getSessionId(), result.sessionId);
		assert.equal(result.manager.getSessionFile(), result.sessionFile);
		assert.equal(result.manager.getCwd(), fx.workspaceA);
		assert.match(result.sessionId, /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/);
		assert.equal(existsSync(result.sessionFile), true);
		assert.equal(readdirSync(sessionsDir).length, 1);
		assert.deepEqual(readdirSync(fx.agentDir), ["sessions"]);

		const header = readHeader(result.sessionFile);
		assert.equal(header.id, result.sessionId);
		assert.equal(header.cwd, fx.workspaceA);
		assert.equal(header.version, 3);
		assert.equal(header.parentSession, undefined);

		appendUserMessage(result.manager, "hello new session");
		const lines = readLines(result.sessionFile);
		assert.equal(lines.length, 2);
		const entry = JSON.parse(lines[1]) as Record<string, unknown>;
		assert.equal(entry.type, "message");
		assert.equal(result.manager.getEntryCount(), 1);

		const explicit = openSessionManagerForAction({
			cwd: fx.workspaceA,
			agentDir: fx.agentDir,
			action: "new",
			sessionId: "session.explicit_1-A",
		});
		assert.equal(explicit.sessionId, "session.explicit_1-A");
		assert.equal(explicit.manager.getSessionId(), "session.explicit_1-A");
		assert.equal(readHeader(explicit.sessionFile).id, "session.explicit_1-A");
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "new",
					sessionId: "session.explicit_1-A",
				}),
			/already exists/,
		);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("new publishes one resumable session after short writes or a lost acknowledgement", (t) => {
	const write = fs.writeFileSync;
	const link = fs.linkSync;
	for (const mode of ["empty", "partial", "late-write", "late-link"]) {
		const fx = makeFixture();
		const dir = join(fx.agentDir, "sessions");
		const options = { cwd: fx.workspaceA, agentDir: fx.agentDir, sessionId: "retry" };
		const create = () => openProductSession(options);
		let injected = false;
		const stub = t.mock.method(fs, "writeFileSync", (...[path, data, flags]: Parameters<typeof write>) => {
			if (mode === "late-link" || typeof data !== "string") return write(path, data, flags);
			write(path, data.slice(0, mode === "empty" ? 0 : mode === "partial" ? 18 : data.length), flags);
			injected = true;
			throw new Error("synthetic storage failure");
		});
		const publish = t.mock.method(fs, "linkSync", (...paths: Parameters<typeof link>) => {
			link(...paths);
			if (mode !== "late-link") return;
			injected = true;
			throw new Error("lost publication acknowledgement");
		});
		syncBuiltinESMExports();
		try {
			if (mode.startsWith("late-")) {
				assert.equal(create().sessionId, options.sessionId);
			} else {
				assert.throws(create, /synthetic storage failure/);
				assert.deepEqual(readdirSync(dir), []);
			}
			assert.ok(injected);
		} finally {
			stub.mock.restore();
			publish.mock.restore();
			syncBuiltinESMExports();
		}
		if (!mode.startsWith("late-")) create();
		assert.throws(create, /already exists.*\/resume retry/);
		const resumed = openProductSession({ ...options, action: "resume" });
		assert.equal(resumed.sessionId, options.sessionId);
		assert.equal(readHeader(resumed.sessionFile).cwd, fx.workspaceA);
		assert.equal(readdirSync(dir).length, 1);
	}
});

test("resume opens the exact existing session file and preserves entries", () => {
	const fx = makeFixture();
	try {
		const created = openSessionManagerForAction({
			cwd: fx.workspaceA,
			agentDir: fx.agentDir,
			action: "new",
		});
		appendUserMessage(created.manager, "first turn");
		appendUserMessage(created.manager, "second turn");
		const entryIds = created.manager.getBranch().map((entry) => entry.id);
		assert.equal(entryIds.length, 2);

		const resumed = openSessionManagerForAction({
			cwd: fx.workspaceA,
			agentDir: fx.agentDir,
			action: "resume",
			sessionId: created.sessionId,
		});
		assert.equal(resumed.action, "resume");
		assert.equal(resumed.sessionId, created.sessionId);
		assert.equal(resumed.sessionFile, created.sessionFile);
		assert.equal(resumed.sessionDir, join(fx.agentDir, "sessions"));
		assert.equal(resumed.manager.isPersisted(), true);
		assert.equal(resumed.manager.getCwd(), fx.workspaceA);
		assert.equal(resumed.manager.getEntryCount(), 2);
		assert.deepEqual(
			resumed.manager.getBranch().map((entry) => entry.id),
			entryIds,
		);

		const before = readLines(resumed.sessionFile).length;
		appendUserMessage(resumed.manager, "third turn");
		assert.equal(readLines(resumed.sessionFile).length, before + 1);
		const reResumed = openSessionManagerForAction({
			cwd: fx.workspaceA,
			agentDir: fx.agentDir,
			action: "resume",
			sessionId: created.sessionId,
		});
		assert.equal(reResumed.manager.getEntryCount(), 3);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("fork branches from parent preserving parentSession and entry tree", () => {
	const fx = makeFixture();
	try {
		const parent = openSessionManagerForAction({
			cwd: fx.workspaceA,
			agentDir: fx.agentDir,
			action: "new",
		});
		appendUserMessage(parent.manager, "parent turn one");
		appendUserMessage(parent.manager, "parent turn two");
		const parentBranchIds = parent.manager.getBranch().map((entry) => entry.id);
		const parentLinesBefore = readLines(parent.sessionFile).length;

		const forked = openSessionManagerForAction({
			cwd: fx.workspaceA,
			agentDir: fx.agentDir,
			action: "fork",
			parentSessionId: parent.sessionId,
		});
		assert.equal(forked.action, "fork");
		assert.notEqual(forked.sessionId, parent.sessionId);
		assert.notEqual(forked.sessionFile, parent.sessionFile);
		assert.equal(forked.parentSessionFile, parent.sessionFile);
		assert.equal(forked.sessionDir, join(fx.agentDir, "sessions"));
		assert.equal(forked.manager.isPersisted(), true);
		assert.equal(forked.manager.getCwd(), fx.workspaceA);
		assert.equal(forked.manager.getSessionId(), forked.sessionId);
		assert.equal(forked.manager.getSessionFile(), forked.sessionFile);
		assert.equal(existsSync(forked.sessionFile), true);

		const header = readHeader(forked.sessionFile);
		assert.equal(header.id, forked.sessionId);
		assert.equal(header.parentSession, parent.sessionFile);
		assert.equal(header.cwd, fx.workspaceA);
		assert.deepEqual(
			forked.manager.getBranch().map((entry) => entry.id),
			parentBranchIds,
		);
		assert.equal(forked.manager.getEntryCount(), parent.manager.getEntryCount());

		appendUserMessage(forked.manager, "fork-only turn");
		assert.equal(readLines(parent.sessionFile).length, parentLinesBefore);
		assert.equal(readLines(forked.sessionFile).length, parentLinesBefore + 1);
		assert.equal(forked.manager.getEntryCount(), parent.manager.getEntryCount() + 1);

		const explicitFork = openSessionManagerForAction({
			cwd: fx.workspaceA,
			agentDir: fx.agentDir,
			action: "fork",
			parentSessionId: parent.sessionId,
			sessionId: "fork-explicit-1",
		});
		assert.equal(explicitFork.sessionId, "fork-explicit-1");
		assert.equal(readHeader(explicitFork.sessionFile).parentSession, parent.sessionFile);
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "fork",
					parentSessionId: parent.sessionId,
					sessionId: "fork-explicit-1",
				}),
			/already exists/,
		);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("different cwd and agentDir stay isolated while sharing explicit sessions root per agentDir", () => {
	const fx = makeFixture();
	try {
		const sessionsDir = join(fx.agentDir, "sessions");
		const sessionA = openSessionManagerForAction({
			cwd: fx.workspaceA,
			agentDir: fx.agentDir,
			action: "new",
		});
		appendUserMessage(sessionA.manager, "workspace A only");
		const sessionB = openSessionManagerForAction({
			cwd: fx.workspaceB,
			agentDir: fx.agentDir,
			action: "new",
		});
		appendUserMessage(sessionB.manager, "workspace B only");
		assert.equal(sessionA.sessionDir, sessionsDir);
		assert.equal(sessionB.sessionDir, sessionsDir);
		assert.equal(readdirSync(sessionsDir).length, 2);

		// Same sessions root, but cwd discovery isolation hides other-workspace sessions.
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: fx.workspaceB,
					agentDir: fx.agentDir,
					action: "resume",
					sessionId: sessionA.sessionId,
				}),
			/session not found/,
		);
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "resume",
					sessionId: sessionB.sessionId,
				}),
			/session not found/,
		);
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: fx.workspaceB,
					agentDir: fx.agentDir,
					action: "fork",
					parentSessionId: sessionA.sessionId,
				}),
			/parent session not found/,
		);
		const resumedA = openSessionManagerForAction({
			cwd: fx.workspaceA,
			agentDir: fx.agentDir,
			action: "resume",
			sessionId: sessionA.sessionId,
		});
		assert.equal(resumedA.sessionFile, sessionA.sessionFile);

		// A different explicit agentDir never falls back to the first one or to ~/.pi.
		const agentDir2 = join(fx.base, "agent-2");
		mkdirSync(agentDir2, { recursive: true });
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: fx.workspaceA,
					agentDir: agentDir2,
					action: "resume",
					sessionId: sessionA.sessionId,
				}),
			/sessions directory does not exist/,
		);
		mkdirSync(join(agentDir2, "sessions"), { recursive: true });
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: fx.workspaceA,
					agentDir: agentDir2,
					action: "resume",
					sessionId: sessionA.sessionId,
				}),
			/session not found/,
		);
		assert.equal(readdirSync(join(agentDir2, "sessions")).length, 0);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("invalid inputs, unknown ids, and missing directories fail closed with clear errors", () => {
	const fx = makeFixture();
	try {
		// Seed one real session so id-specific failures are distinguished from directory failures.
		const existing = openSessionManagerForAction({
			cwd: fx.workspaceA,
			agentDir: fx.agentDir,
			action: "new",
		});
		const missingDir = join(fx.base, "missing");
		const filePath = join(fx.base, "not-a-dir");
		writeFileSync(filePath, "x", "utf8");

		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: " ",
					agentDir: fx.agentDir,
					action: "new",
				}),
			/cwd is required/,
		);
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: fx.workspaceA,
					agentDir: "",
					action: "new",
				}),
			/agentDir is required/,
		);
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "clone" as unknown as "new",
				}),
			/invalid session lifecycle action/,
		);
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: missingDir,
					agentDir: fx.agentDir,
					action: "new",
				}),
			/cwd does not exist/,
		);
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: fx.workspaceA,
					agentDir: missingDir,
					action: "new",
				}),
			/agentDir does not exist/,
		);
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: filePath,
					agentDir: fx.agentDir,
					action: "new",
				}),
			/cwd is not a directory/,
		);
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: fx.workspaceA,
					agentDir: filePath,
					action: "new",
				}),
			/agentDir is not a directory/,
		);

		const timeouts = [
			{
				options: { cwd: fx.workspaceA, agentDir: fx.agentDir, action: "resume" as const },
				pattern: /resume requires sessionId/,
			},
			{
				options: {
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "resume" as const,
					sessionId: "",
				},
				pattern: /sessionId must be a non-empty string/,
			},
			{
				options: {
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "resume" as const,
					sessionId: "../escape",
				},
				pattern: /invalid session id/,
			},
			{
				options: {
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "resume" as const,
					sessionId: "-leading",
				},
				pattern: /invalid session id/,
			},
			{
				options: {
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "resume" as const,
					sessionId: "trailing-",
				},
				pattern: /invalid session id/,
			},
			{
				options: {
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "resume" as const,
					sessionId: "unknown-session-id",
				},
				pattern: /session not found/,
			},
			{
				options: {
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "fork" as const,
				},
				pattern: /fork requires parentSessionId/,
			},
			{
				options: {
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "fork" as const,
					parentSessionId: "bad/id",
				},
				pattern: /invalid session id/,
			},
			{
				options: {
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "fork" as const,
					parentSessionId: "unknown-parent-id",
				},
				pattern: /parent session not found/,
			},
			{
				options: {
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "new" as const,
					sessionId: "bad..",
				},
				pattern: /invalid session id/,
			},
			{
				options: {
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "new" as const,
					parentSessionId: existing.sessionId,
				},
				pattern: /parentSessionId is only valid for fork/,
			},
			{
				options: {
					cwd: fx.workspaceA,
					agentDir: fx.agentDir,
					action: "resume" as const,
					sessionId: existing.sessionId,
					parentSessionId: existing.sessionId,
				},
				pattern: /parentSessionId is only valid for fork/,
			},
		];
		for (const { options, pattern } of timeouts) {
			assert.throws(() => openSessionManagerForAction(options), pattern);
		}

		// A non-directory sessions root fails closed instead of writing elsewhere.
		const badAgent = join(fx.base, "agent-sessions-file");
		mkdirSync(badAgent, { recursive: true });
		writeFileSync(join(badAgent, "sessions"), "not-a-directory", "utf8");
		assert.throws(
			() =>
				openSessionManagerForAction({
					cwd: fx.workspaceA,
					agentDir: badAgent,
					action: "new",
				}),
			/sessions directory is not a directory/,
		);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("removeCandidateSessionFile only removes new/fork candidates inside the explicit sessions dir", () => {
	const fx = makeFixture();
	try {
		const created = openSessionManagerForAction({
			cwd: fx.workspaceA,
			agentDir: fx.agentDir,
			action: "new",
			sessionId: "candidate-remove",
		});
		assert.equal(existsSync(created.sessionFile), true);
		removeCandidateSessionFile(undefined, created.sessionDir);
		removeCandidateSessionFile(created.sessionFile, created.sessionDir);
		assert.equal(existsSync(created.sessionFile), false);

		const outsider = join(fx.base, "outside-session.jsonl");
		writeFileSync(outsider, "keep", "utf8");
		assert.throws(
			() => removeCandidateSessionFile(outsider, created.sessionDir),
			/outside explicit sessions directory/,
		);
		assert.equal(existsSync(outsider), true);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("product startup persists even an empty session and the first message survives reopening", () => {
	const fx = makeFixture();
	const options = { cwd: fx.workspaceA, agentDir: fx.agentDir };
	assert.deepEqual(listWorkspaceSessions(options), []);
	assert.deepEqual(readdirSync(fx.agentDir), []);
	const empty = openProductSession(options);
	assert.equal(empty.action, "new");
	assert.equal(empty.manager.isPersisted(), true);
	assert.equal(readLines(empty.sessionFile).length, 1);
	assert.equal(empty.manager.getEntryCount(), 0);
	assert.deepEqual(
		listWorkspaceSessions(options).map((row) => row.id),
		[empty.sessionId],
	);
	const reopened = openProductSession({ ...options, action: "resume", sessionId: empty.sessionId });
	appendUserMessage(reopened.manager, "first persisted product turn");
	const resumed = openProductSession({ ...options, action: "resume", sessionId: empty.sessionId });
	assert.equal(resumed.manager.getEntryCount(), 1);
	assert.match(readLines(resumed.sessionFile)[1], /first persisted product turn/);
	assert.equal(readLines(resumed.sessionFile).length, 2);
});

test("workspace history sorts private labels and omits foreign, malformed and linked sessions", (t) => {
	const previous = process.env.TZ;
	process.env.TZ = "Asia/Shanghai";
	t.after(() => {
		if (previous === undefined) delete process.env.TZ;
		else process.env.TZ = previous;
	});
	const fx = makeFixture();
	const options = { cwd: fx.workspaceA, agentDir: fx.agentDir };
	const older = openProductSession({ ...options, sessionId: "older" });
	appendUserMessage(older.manager, "synthetic private first message");
	const newer = openProductSession({ ...options, sessionId: "newer" });
	const foreign = openProductSession({ ...options, cwd: fx.workspaceB, sessionId: "foreign" });
	utimesSync(older.sessionFile, new Date("2026-01-01T12:10:00Z"), new Date("2026-01-01T12:10:00Z"));
	utimesSync(newer.sessionFile, new Date("2026-01-02T12:10:00Z"), new Date("2026-01-02T12:10:00Z"));
	utimesSync(foreign.sessionFile, new Date("2026-01-03T12:10:00Z"), new Date("2026-01-03T12:10:00Z"));
	writeFileSync(join(newer.sessionDir, "malformed.jsonl"), "broken session header\n");
	const outOfScope = join(fx.base, "target.jsonl");
	writeFileSync(outOfScope, `${JSON.stringify({ ...readHeader(newer.sessionFile), id: "linked" })}\n`);
	symlinkSync(outOfScope, join(newer.sessionDir, "linked.jsonl"));
	assert.deepEqual(listWorkspaceSessions(options), [
		{ id: "newer", label: "Session 2026-01-02 20:10", updatedAt: "2026-01-02T12:10:00.000Z" },
		{ id: "older", label: "Session 2026-01-01 20:10", updatedAt: "2026-01-01T12:10:00.000Z" },
	]);
	assert.deepEqual(
		listWorkspaceSessions({ ...options, limit: 1 }).map((row) => row.id),
		["newer"],
	);
	assert.throws(() => openProductSession({ ...options, action: "resume", sessionId: "linked" }), /not found/);
	assert.throws(() => openProductSession({ ...options, action: "fork", parentSessionId: "linked" }), /not found/);
	assert.throws(() => openProductSession({ ...options, action: "resume", sessionId: "foreign" }), /not found/);
	const forked = openProductSession({ ...options, action: "fork", parentSessionId: "older" });
	assert.equal(forked.manager.getEntryCount(), 1);
});

test("a symlink at agentDir/sessions cannot redirect listing, lifecycle or candidate cleanup", () => {
	const fx = makeFixture();
	const options = { cwd: fx.workspaceA, agentDir: fx.agentDir };
	const redirected = join(fx.base, "redirected");
	const sessionsDir = join(fx.agentDir, "sessions");
	mkdirSync(redirected);
	const outsideFile = join(redirected, "existing.jsonl");
	writeFileSync(outsideFile, "outside test fixture");
	symlinkSync(redirected, sessionsDir, "dir");
	assert.throws(() => listWorkspaceSessions(options), /symbolic link/);
	assert.throws(() => openProductSession(options), /symbolic link/);
	assert.throws(() => openProductSession({ ...options, action: "resume", sessionId: "existing" }), /symbolic link/);
	assert.throws(
		() => openProductSession({ ...options, action: "fork", parentSessionId: "existing" }),
		/symbolic link/,
	);
	assert.throws(() => removeCandidateSessionFile(join(sessionsDir, "existing.jsonl"), sessionsDir), /symbolic link/);
	assert.equal(readFileSync(outsideFile, "utf8"), "outside test fixture");
});
