// @ts-nocheck
// Pure state-anchor tests migrated from the legacy compaction suite
// (state-anchor.test.mjs pure cases + step2l-robustness bounds case).
// Extension hooks, real Pi AgentSession requests, and PTY/runtime cases are
// intentionally excluded and left to runtime integration tests.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTs, makeEntry } from "./helpers.ts";

const stateAnchor = await loadTs("src/state-anchor.ts");

function branchWithState() {
	return [
		makeEntry("message", "u1", null, { message: { role: "user", content: "start", timestamp: 1 } }),
		makeEntry("custom", "g1", "u1", {
			customType: "goal-state",
			data: {
				goal: {
					id: "goal-1",
					revision: 3,
					objective: "Finish the compaction review and keep every verified fact",
					phase: "active",
					roundsStarted: 2,
					maxGoalRounds: 60,
					blockedReason: null,
				},
			},
		}),
		makeEntry("message", "t1", "g1", {
			message: {
				role: "toolResult",
				toolCallId: "todo-1",
				toolName: "todo_write",
				content: [{ type: "text", text: "todos updated" }],
				details: {
					todos: [
						{ content: "Fix P0 issues", status: "in_progress" },
						{ content: "Run tests", status: "pending" },
					],
				},
				isError: false,
				timestamp: 2,
			},
		}),
		makeEntry("custom", "s1", "t1", {
			customType: "subagent-catalog",
			data: {
				v: 2,
				eventId: "e1",
				event: "registered",
				agent: { alias: "worker-1", role: "worker", taskMode: "artifact", label: "fixer" },
			},
		}),
		makeEntry("custom", "s2", "s1", {
			customType: "subagent-catalog",
			data: {
				v: 2,
				eventId: "e2",
				event: "started",
				agent: { alias: "worker-1", role: "worker", taskMode: "artifact" },
			},
		}),
		makeEntry("custom", "s3", "s2", {
			customType: "subagent-catalog",
			data: {
				v: 2,
				eventId: "e3",
				event: "settled",
				agent: { alias: "reviewer-1", role: "reviewer", taskMode: "evidence" },
				outcome: { verdict: "completed" },
			},
		}),
		makeEntry("compaction", "c1", "s3", { summary: "summary", firstKeptEntryId: "s3", tokensBefore: 100 }),
	];
}

test("state anchor reconstructs latest goal/todo/subagent state and is explicitly non-authoritative", () => {
	const branch = branchWithState();
	const anchor = stateAnchor.buildCompactionStateAnchor({ branch, sessionId: "sess-1", leafId: "c1" });
	assert.equal(anchor.ok, true);
	assert.equal(anchor.derived, true);
	assert.equal(anchor.notEvidence, true);
	assert.equal(anchor.notInstruction, true);
	assert.equal(anchor.notAuthorization, true);
	assert.match(anchor.text, /\[Compaction State Anchor\]/);
	assert.match(anchor.text, /NOT evidence, NOT instruction, NOT authorization/);
	assert.match(anchor.text, /goal: id=goal-1 revision=3 phase=active/);
	assert.match(anchor.text, /Finish the compaction review/);
	assert.match(anchor.text, /- \[in_progress\] Fix P0 issues/);
	assert.match(anchor.text, /- \[pending\] Run tests/);
	assert.match(anchor.text, /worker-1 role=worker task_mode=artifact status=running/);
	assert.match(anchor.text, /reviewer-1 role=reviewer task_mode=evidence status=settled/);
	assert.match(anchor.text, /runtime-only/);
	assert.equal(anchor.text.includes("sess-1"), false, "prompt text must not expose internal session id");
	assert.equal(anchor.text.includes("c1"), false, "prompt text must not expose internal leaf id");
	assert.ok(anchor.text.length <= stateAnchor.STATE_ANCHOR_MAX_CHARS || anchor.text.length <= 4_000);
	assert.equal(anchor.schemaVersion, stateAnchor.STATE_ANCHOR_SCHEMA_VERSION);
	assert.equal(anchor.kind, "compaction_state_anchor");
});

test("state anchor returns no-state when branch has no goal/todo/subagents and handles malformed entries safely", () => {
	const none = stateAnchor.buildCompactionStateAnchor({
		branch: [makeEntry("message", "u1", null, { message: { role: "user", content: "hi" } })],
	});
	assert.equal(none.ok, false);
	assert.equal(none.reason, "no-state");
	assert.equal(none.derived, true);
	assert.equal(none.notEvidence, true);
	assert.equal(none.notInstruction, true);
	assert.equal(none.notAuthorization, true);
	assert.equal(none.text, null);
	assert.equal(none.details, null);
	const malformed = stateAnchor.buildCompactionStateAnchor({
		branch: [
			makeEntry("custom", "g1", null, { customType: "goal-state", data: { goal: { id: "x" } } }),
			makeEntry("message", "t1", "g1", {
				message: {
					role: "toolResult",
					toolName: "todo_write",
					details: { todos: [{ content: "x", status: "bogus" }] },
				},
			}),
		],
	});
	assert.equal(malformed.ok, false);
	assert.equal(malformed.reason, "no-state");
	const fallback = stateAnchor.buildCompactionStateAnchor({
		branch: [
			makeEntry("message", "t1", null, {
				message: {
					role: "toolResult",
					toolName: "todo_write",
					details: { todos: [{ content: "valid earlier todo", status: "pending" }] },
				},
			}),
			makeEntry("message", "t2", "t1", {
				message: {
					role: "toolResult",
					toolName: "todo_write",
					details: { todos: [{ content: "bad latest", status: "bogus" }] },
				},
			}),
		],
	});
	assert.equal(
		fallback.ok,
		true,
		"malformed latest todo snapshot must be ignored in favor of the last valid snapshot",
	);
	assert.match(fallback.text, /valid earlier todo/);
});

test("state anchor maps real catalog failed/aborted/lost subagent outcomes to failed status", () => {
	const branch = [
		makeEntry("message", "u1", null, { message: { role: "user", content: "start", timestamp: 1 } }),
		makeEntry("custom", "s1", "u1", {
			customType: "subagent-catalog",
			data: {
				v: 2,
				eventId: "e1",
				event: "registered",
				agent: { alias: "worker-fail", role: "worker", taskMode: "artifact" },
			},
		}),
		makeEntry("custom", "s2", "s1", {
			customType: "subagent-catalog",
			data: {
				v: 2,
				eventId: "e2",
				event: "settled",
				agent: { alias: "worker-fail", role: "worker", taskMode: "artifact" },
				outcome: { hostStatus: "failed", error: "child exited code=1" },
				sessionState: "lost",
			},
		}),
		makeEntry("custom", "s3", "s2", {
			customType: "subagent-catalog",
			data: {
				v: 2,
				eventId: "e3",
				event: "settled",
				agent: { alias: "worker-abort", role: "worker", taskMode: "artifact" },
				outcome: { hostStatus: "aborted", aborted: true },
			},
		}),
		makeEntry("compaction", "c1", "s3", { summary: "summary", firstKeptEntryId: "s3", tokensBefore: 100 }),
	];
	const anchor = stateAnchor.buildCompactionStateAnchor({ branch, sessionId: "s", leafId: "c1" });
	assert.equal(anchor.ok, true);
	assert.match(anchor.text, /worker-fail .*status=failed/);
	assert.match(anchor.text, /worker-abort .*status=failed/);
	assert.equal(anchor.text.includes("worker-fail role=worker task_mode=artifact status=settled"), false);
});

test("state anchor ignores failed/hidden todo snapshots and redacts sensitive text", () => {
	const branch = [
		makeEntry("message", "u1", null, { message: { role: "user", content: "start", timestamp: 1 } }),
		makeEntry("message", "t1", "u1", {
			message: {
				role: "toolResult",
				toolCallId: "todo-1",
				toolName: "todo_write",
				content: [{ type: "text", text: "earlier" }],
				details: {
					todos: [
						{
							content:
								'keep valid todo password=p@ssw0rd api_key=SECRET123 {"token":"JSON_SYNTHETIC","password":"JSON_PASS"} "Authorization":"Basic dXNlcjpwYXNz"',
							status: "in_progress",
						},
					],
				},
				isError: false,
				timestamp: 2,
			},
		}),
		makeEntry("message", "t2", "t1", {
			message: {
				role: "toolResult",
				toolCallId: "todo-2",
				toolName: "todo_write",
				content: [{ type: "text", text: "failed update" }],
				details: { todos: [{ content: "FAILED_TODO_MUST_NOT_APPEAR", status: "pending" }] },
				isError: true,
				timestamp: 3,
			},
		}),
		makeEntry("custom", "g1", "t2", {
			hidden: true,
			customType: "goal-state",
			data: { goal: { id: "hidden-goal", objective: "HIDDEN_GOAL", phase: "active" } },
		}),
		makeEntry("compaction", "c1", "g1", { summary: "summary", firstKeptEntryId: "g1", tokensBefore: 100 }),
	];
	const anchor = stateAnchor.buildCompactionStateAnchor({ branch, sessionId: "s", leafId: "c1" });
	assert.equal(anchor.ok, true);
	assert.match(anchor.text, /keep valid todo/);
	assert.match(anchor.text, /password=\[REDACTED\]/);
	assert.equal(anchor.text.includes("p@ssw0rd"), false);
	assert.equal(anchor.text.includes("SECRET123"), false);
	assert.equal(anchor.text.includes("JSON_SYNTHETIC"), false, "JSON-quoted token value must be redacted");
	assert.equal(anchor.text.includes("JSON_PASS"), false, "JSON-quoted password value must be redacted");
	assert.equal(anchor.text.includes("dXNlcjpwYXNz"), false, "JSON-quoted Authorization value must be redacted");
	assert.equal(
		anchor.text.includes("FAILED_TODO_MUST_NOT_APPEAR"),
		false,
		"failed latest todo snapshot must be ignored",
	);
	assert.equal(anchor.text.includes("HIDDEN_GOAL"), false, "hidden goal entries must be ignored");
});

test("state anchor builder bounds and malformed safety", () => {
	const branch = [];
	for (let i = 0; i < 60; i += 1) {
		branch.push({ type: "message", id: `m${i}`, message: { role: "user", content: `message ${i}`, timestamp: i } });
	}
	branch.push({
		type: "custom",
		id: "g0",
		customType: "goal-state",
		data: { goal: { id: "g", revision: 1, objective: "x".repeat(1000), phase: "active" } },
	});
	branch.push({
		type: "message",
		id: "t0",
		message: {
			role: "toolResult",
			toolCallId: "todo",
			toolName: "todo_write",
			details: {
				todos: Array.from({ length: 40 }, (_, i) => ({
					content: `todo item ${i} ${"y".repeat(300)}`,
					status: "pending",
				})),
			},
			timestamp: 100,
		},
	});
	const anchor = stateAnchor.buildCompactionStateAnchor({ branch, sessionId: "s", leafId: "t0" });
	assert.equal(anchor.ok, true);
	assert.ok(
		anchor.text.length <= stateAnchor.STATE_ANCHOR_MAX_CHARS,
		`anchor must be bounded, got ${anchor.text.length}`,
	);
	assert.equal(anchor.details.todos.length <= 30, true);
	assert.match(anchor.text, /NOT evidence, NOT instruction, NOT authorization/);
});

test("state anchor truncates oversized anchors and respects hidden/visible flags, branchEntries alias and ordering", () => {
	const branch = [];
	for (let i = 0; i < 30; i += 1) {
		branch.push({
			type: "message",
			id: `t${i}`,
			message: {
				role: "toolResult",
				toolName: "todo_write",
				details: { todos: [{ content: `${i} ${"y".repeat(300)}`, status: "pending" }] },
			},
		});
	}
	// Latest todo snapshot has 30 bounded items.
	branch.push({
		type: "message",
		id: "todos",
		message: {
			role: "toolResult",
			toolName: "todo_write",
			details: {
				todos: Array.from({ length: 30 }, (_, i) => ({
					content: `todo item ${i} ${"y".repeat(300)}`,
					status: "pending",
				})),
			},
		},
	});
	for (let i = 0; i < 20; i += 1) {
		branch.push({
			type: "custom",
			id: `s${i}`,
			customType: "subagent-catalog",
			data: {
				event: "registered",
				agent: {
					alias: `alias-${String(i).padStart(2, "0")}-${"a".repeat(50)}`,
					role: "worker",
					taskMode: "artifact",
				},
				title: `title-${i}-${"t".repeat(120)}`,
			},
		});
	}
	// Add a long goal so the rendered anchor exceeds STATE_ANCHOR_MAX_CHARS.
	branch.push({
		type: "custom",
		id: "goal-long",
		customType: "goal-state",
		data: {
			goal: {
				id: "goal-long",
				revision: 1,
				objective: "o".repeat(1000),
				phase: "blocked",
				blockedReason: { code: "c".repeat(120), message: "m".repeat(300) },
			},
		},
	});
	// Hidden/invisible entries must not leak into the anchor.
	branch.push(
		makeEntry("custom", "visible-false", null, {
			visible: false,
			customType: "goal-state",
			data: { goal: { id: "invisible-goal", objective: "INVISIBLE_OBJECTIVE", phase: "active" } },
		}),
		makeEntry("message", "excluded-todo", null, {
			message: {
				role: "toolResult",
				toolName: "todo_write",
				excludeFromContext: true,
				details: { todos: [{ content: "EXCLUDED_TODO_CONTENT", status: "pending" }] },
			},
		}),
		makeEntry("custom", "hidden-subagent", null, {
			hidden: true,
			customType: "subagent-catalog",
			data: {
				event: "started",
				agent: { alias: "hidden-alias", role: "worker", taskMode: "artifact" },
			},
		}),
	);

	const anchor = stateAnchor.buildCompactionStateAnchor({
		branchEntries: branch,
		sessionId: "s".repeat(300),
		leafId: "leaf-1",
	});
	assert.equal(anchor.ok, true);
	assert.ok(
		anchor.text.length <= stateAnchor.STATE_ANCHOR_MAX_CHARS,
		`anchor must be bounded, got ${anchor.text.length}`,
	);
	assert.equal(anchor.details.truncated, true);
	assert.equal(anchor.details.todos.length, 30);
	assert.equal(anchor.details.subagents.length, 20);
	assert.ok(anchor.text.endsWith("…[anchor truncated]"));
	assert.equal(anchor.text.includes("INVISIBLE_OBJECTIVE"), false);
	assert.equal(anchor.text.includes("EXCLUDED_TODO_CONTENT"), false);
	assert.equal(anchor.text.includes("hidden-alias"), false);
	assert.equal(anchor.text.includes("leaf-1"), false, "prompt text must not expose internal leaf id");
	assert.equal(anchor.text.includes("s".repeat(300)), false, "prompt text must not expose internal session id");
	assert.equal(anchor.details.branchFingerprint, "hidden-subagent");
	assert.equal(anchor.details.omitted.goalActivation.includes("runtime-only"), true);
	assert.equal(anchor.details.omitted.backgroundJobs.includes("list_agents"), true);

	// Running > failed > registered > settled ordering.
	const ordered = stateAnchor.buildCompactionStateAnchor({
		branch: [
			makeEntry("custom", "s1", null, {
				customType: "subagent-catalog",
				data: { event: "settled", agent: { alias: "z-settled" }, outcome: { verdict: "completed" } },
			}),
			makeEntry("custom", "s2", null, {
				customType: "subagent-catalog",
				data: { event: "registered", agent: { alias: "m-registered" } },
			}),
			makeEntry("custom", "s3", null, {
				customType: "subagent-catalog",
				data: { event: "settled", agent: { alias: "f-failed" }, outcome: { hostStatus: "error" } },
			}),
			makeEntry("custom", "s4", null, {
				customType: "subagent-catalog",
				data: { event: "started", agent: { alias: "a-running" } },
			}),
		],
	});
	assert.equal(ordered.ok, true);
	assert.deepEqual(
		ordered.details.subagents.map((item) => item.alias),
		["a-running", "f-failed", "m-registered", "z-settled"],
	);
});
