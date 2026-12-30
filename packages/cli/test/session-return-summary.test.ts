import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import {
	buildSessionReturnSummary,
	formatSessionReturnSummary,
	MAX_RETURN_SUMMARY_CHARS,
	MAX_RETURN_SUMMARY_LINES,
	type ReturnSummaryInput,
	type ReturnSummaryResult,
} from "../src/session-return-summary.ts";

const TEST_ROOT = fileURLToPath(
	new URL(`../../../.tmp/cli-session-return-summary-tests-${process.pid}/`, import.meta.url),
);
after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

function cleanPrevious(): NonNullable<ReturnSummaryInput["previous"]> {
	return {
		model: { provider: "openai", model: "gpt-5", thinking: "medium" },
		thinking: "medium",
		todoCounts: { pending: 0, in_progress: 0, completed: 1 },
		goal: { phase: "complete", roundsStarted: 1, maxGoalRounds: 40 },
		pendingQuestions: 0,
		draft: false,
		attachmentsMissing: 0,
		authorizations: 0,
		backgroundRunning: 0,
		backgroundFinished: 0,
	};
}

function cleanCurrent(): NonNullable<ReturnSummaryInput["current"]> {
	return {
		model: { provider: "openai", model: "gpt-5", thinking: "medium" },
		thinking: "medium",
		todoCounts: { pending: 0, in_progress: 0, completed: 1 },
		goal: { phase: "complete", roundsStarted: 1, maxGoalRounds: 40 },
		pendingQuestions: 0,
		draft: false,
		attachmentsMissing: 0,
		authorizations: 0,
		backgroundRunning: 0,
		backgroundFinished: 0,
		goalArmed: true,
	};
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
		Object.freeze(value);
	}
	return value;
}

test("titles cover every label and unknown labels fall back safely", () => {
	const cases: Array<[string, string]> = [
		["resumed", "Resumed session"],
		["forked", "Forked session"],
		["cloned", "Cloned session"],
		["new", "New session"],
		["imported", "Imported session"],
		["switched", "Switched session"],
		["branch", "Navigated branch"],
		["reloaded", "Reloaded settings"],
		["model", "Updated model"],
		["updated", "Updated session"],
	];
	for (const [label, title] of cases) {
		const result = buildSessionReturnSummary({ label });
		assert.equal(result.lines[0], title, label);
		assert.deepEqual(result.changed, [], label);
		if (label === "forked" || label === "cloned" || label === "imported") {
			assert.equal(result.attention.length, 1, label);
			assert.match(result.attention[0]!, /not inherited from the parent session/);
		} else {
			assert.deepEqual(result.attention, [], label);
		}
		assert.deepEqual(result.pending, [], label);
	}
	assert.equal(formatSessionReturnSummary(buildSessionReturnSummary({ label: "resumed" })), "Resumed session");
	// Case-insensitive and trimmed matching.
	assert.equal(buildSessionReturnSummary({ label: "  RESUMED " }).lines[0], "Resumed session");
	// Unknown labels never echo raw input into the title.
	assert.equal(buildSessionReturnSummary({ label: "custom\nlabel" }).lines[0], "Updated session");
	assert.equal(buildSessionReturnSummary({ label: 42 as unknown as string }).lines[0], "Updated session");
});

test("current model and thinking are always shown; identical previous/current does not fabricate changes", () => {
	const previous = cleanPrevious();
	const current = cleanCurrent();
	const result = buildSessionReturnSummary({
		label: "resumed",
		sessionId: "session-1",
		previous,
		current,
	});
	assert.equal(result.lines[0], "Resumed session");
	assert.ok(result.lines.some((line) => line === "Model: openai/gpt-5 · thinking: medium"));
	assert.deepEqual(result.changed, []);
	assert.deepEqual(result.pending, []);
	assert.deepEqual(result.attention, []);
	assert.match(formatSessionReturnSummary(result), /Model: openai\/gpt-5 · thinking: medium/);

	// No previous snapshot: the current model is still displayed and reported as the current value.
	const recovered = buildSessionReturnSummary({
		label: "resumed",
		current: { model: { provider: "anthropic", model: "claude-sonnet", thinking: "high" }, thinking: "high" },
	});
	assert.ok(recovered.lines.includes("Model: anthropic/claude-sonnet · thinking: high"));
	assert.deepEqual(recovered.changed, ["Model: anthropic/claude-sonnet · thinking: high"]);
	assert.deepEqual(recovered.pending, []);
	assert.deepEqual(recovered.attention, []);

	// Thinking-only state (no model object) still displays the current value.
	const thinkingOnly = buildSessionReturnSummary({ label: "model", current: { thinking: "minimal" } });
	assert.equal(thinkingOnly.lines[0], "Updated model");
	assert.ok(thinkingOnly.lines.includes("Thinking: minimal"));
	assert.deepEqual(thinkingOnly.changed, ["Thinking: minimal"]);
});

test("model and thinking changes report from -> to values", () => {
	const result = buildSessionReturnSummary({
		label: "model",
		previous: {
			model: { provider: "openai", model: "gpt-5", thinking: "low" },
			thinking: "low",
		},
		current: {
			model: { provider: "anthropic", model: "claude-sonnet", thinking: "high" },
			thinking: "high",
		},
	});
	assert.equal(result.lines[0], "Updated model");
	assert.ok(result.lines.includes("Model: openai/gpt-5 → anthropic/claude-sonnet · thinking: low → high"));
	assert.deepEqual(result.changed, ["Model: openai/gpt-5 → anthropic/claude-sonnet", "Thinking: low → high"]);
	const formatted = formatSessionReturnSummary(result);
	assert.match(formatted, /openai\/gpt-5 → anthropic\/claude-sonnet/);
	assert.match(formatted, /anthropic\/claude-sonnet/);
	assert.match(formatted, /thinking: low → high/);

	// Same model, changed thinking from the state-level field.
	const thinkingChange = buildSessionReturnSummary({
		label: "updated",
		previous: { model: { provider: "p", model: "m" }, thinking: "low" },
		current: { model: { provider: "p", model: "m" }, thinking: "xhigh" },
	});
	assert.ok(thinkingChange.lines.includes("Model: p/m · thinking: low → xhigh"));
	assert.deepEqual(thinkingChange.changed, ["Thinking: low → xhigh"]);

	// Current state-level thinking overrides model.thinking.
	const override = buildSessionReturnSummary({
		label: "updated",
		current: { model: { provider: "p", model: "m", thinking: "low" }, thinking: "max" },
	});
	assert.ok(override.lines.includes("Model: p/m · thinking: max"));
});

test("todo count changes and waiting/in-progress counts are reported", () => {
	const changed = buildSessionReturnSummary({
		label: "updated",
		previous: { todoCounts: { pending: 2, in_progress: 1, completed: 3 } },
		current: { todoCounts: { pending: 1, in_progress: 0, completed: 4 } },
	});
	assert.deepEqual(changed.changed, [
		"Todo: 2 pending, 1 in progress, 3 completed → 1 pending, 0 in progress, 4 completed",
	]);
	assert.ok(changed.lines.some((line) => line.startsWith("Todo:")));

	const unchanged = buildSessionReturnSummary({
		label: "updated",
		previous: { todoCounts: { pending: 2, in_progress: 1, completed: 3 } },
		current: { todoCounts: { pending: 2, in_progress: 1, completed: 3 } },
	});
	assert.deepEqual(unchanged.changed, []);

	const first = buildSessionReturnSummary({
		label: "resumed",
		current: { todoCounts: { pending: 3, completed: 0 } },
	});
	assert.deepEqual(first.changed, ["Todo: 3 pending, 0 completed"]);

	const cleared = buildSessionReturnSummary({
		label: "updated",
		previous: { todoCounts: { pending: 2, completed: 0 } },
		current: { todoCounts: { pending: 0, completed: 2 } },
	});
	assert.deepEqual(cleared.changed, ["Todo: 2 pending, 0 completed → 0 pending, 2 completed"]);
});

test("goal phase, rounds, pauseReason changes and paused / active-disarmed / budget prompts", () => {
	const changed = buildSessionReturnSummary({
		label: "switched",
		previous: {
			goal: { phase: "active", roundsStarted: 1, maxGoalRounds: 40 },
		},
		current: {
			goal: {
				text: "Finish analysis",
				phase: "paused",
				roundsStarted: 2,
				maxGoalRounds: 40,
				pauseReason: "user paused",
			},
			goalArmed: false,
		},
	});
	assert.ok(changed.changed.some((item) => item.includes("phase active → paused")));
	assert.ok(changed.changed.some((item) => item.includes("rounds 1/40 → 2/40")));
	assert.ok(changed.changed.some((item) => item.includes("pauseReason none → user paused")));
	const paused = changed.pending.find((item) => item.includes("paused"));
	assert.ok(paused, changed.pending.join("\n"));
	assert.match(paused ?? "", /Goal "Finish analysis"/);
	assert.match(paused ?? "", /pause reason: user paused/);
	assert.match(paused ?? "", /rounds 2\/40, remaining 38/);
	assert.match(paused ?? "", /explicitly resume/);

	// Active + disarmed: automatic rounds stay paused until explicit resume, with pauseReason and remaining budget.
	const disarmed = buildSessionReturnSummary({
		label: "reloaded",
		current: {
			goal: {
				text: "Finish analysis",
				phase: "active",
				roundsStarted: 3,
				maxGoalRounds: 40,
				pauseReason: "reopened after switch",
			},
			goalArmed: false,
		},
	});
	const disarmedLine = disarmed.pending.find((item) => item.includes("active but disarmed"));
	assert.ok(disarmedLine, disarmed.pending.join("\n"));
	assert.match(disarmedLine ?? "", /reopening\/switching/);
	assert.match(disarmedLine ?? "", /explicitly resume the goal/);
	assert.match(disarmedLine ?? "", /pause reason: reopened after switch/);
	assert.match(disarmedLine ?? "", /rounds 3\/40, remaining 37/);

	// Active + armed: no disarmed / paused prompt.
	const armed = buildSessionReturnSummary({
		label: "resumed",
		current: { goal: { phase: "active", roundsStarted: 3, maxGoalRounds: 40 }, goalArmed: true },
	});
	assert.deepEqual(armed.pending, []);

	// Budget exhausted: point user at max_goal_rounds.
	const exhausted = buildSessionReturnSummary({
		label: "resumed",
		current: { goal: { phase: "active", roundsStarted: 40, maxGoalRounds: 40 }, goalArmed: true },
	});
	assert.ok(exhausted.pending.some((item) => /budget exhausted \(40\/40 rounds; remaining 0\)/.test(item)));
	assert.ok(exhausted.pending.some((item) => item.includes("adjust max_goal_rounds")));
	assert.ok(exhausted.pending.some((item) => item.includes("remaining 0")));

	// A completed goal at the round limit does not need a budget warning.
	const complete = buildSessionReturnSummary({
		label: "resumed",
		current: { goal: { phase: "complete", roundsStarted: 40, maxGoalRounds: 40 }, goalArmed: true },
	});
	assert.deepEqual(complete.pending, []);

	// Goal appearing / disappearing is reported.
	const appeared = buildSessionReturnSummary({
		label: "updated",
		current: { goal: { text: "New goal", phase: "active", roundsStarted: 0, maxGoalRounds: 40 } },
	});
	assert.ok(appeared.changed.some((item) => item.startsWith('Goal "New goal": phase active')));
	const cleared = buildSessionReturnSummary({
		label: "updated",
		previous: { goal: { phase: "paused", roundsStarted: 2, maxGoalRounds: 40, pauseReason: "x" } },
		current: {},
	});
	assert.ok(cleared.changed.some((item) => item.includes("Goal: cleared (was paused)")));
});

test("pending and deferred questions are summarized without auto-opening or authorizing old answers", () => {
	const result = buildSessionReturnSummary({
		label: "resumed",
		previous: { pendingQuestions: 0 },
		current: { pendingQuestions: 2 },
	});
	assert.ok(result.changed.includes("Pending questions (待答): 0 → 2"));
	assert.equal(result.pending.length, 1);
	const pending = result.pending[0]!;
	assert.match(pending, /待答/);
	assert.match(pending, /2 pending\/deferred question\(s\)/);
	assert.match(pending, /not opened automatically/);
	assert.match(pending, /older answers do not authorize actions/);
	assert.ok(result.lines.includes(pending));

	const resolved = buildSessionReturnSummary({
		label: "resumed",
		previous: { pendingQuestions: 2 },
		current: { pendingQuestions: 0 },
	});
	assert.ok(resolved.changed.includes("Pending questions (待答): 2 → 0"));
	assert.deepEqual(resolved.pending, []);

	const first = buildSessionReturnSummary({
		label: "resumed",
		current: { pendingQuestions: 1 },
	});
	assert.ok(first.changed.includes("Pending questions (待答): 1"));
	assert.equal(first.pending.length, 1);
});

test("draft and missing-attachment changes are reported with a missing-attachment warning", () => {
	const draft = buildSessionReturnSummary({
		label: "branch",
		previous: { draft: false },
		current: { draft: true },
	});
	assert.deepEqual(draft.changed, ["Draft: no draft → unsent draft present"]);

	const cleared = buildSessionReturnSummary({
		label: "resumed",
		previous: { draft: true },
		current: { draft: false },
	});
	assert.deepEqual(cleared.changed, ["Draft: unsent draft present → no draft"]);

	const missing = buildSessionReturnSummary({
		label: "resumed",
		previous: { attachmentsMissing: 1 },
		current: { attachmentsMissing: 2 },
	});
	assert.ok(missing.changed.includes("Missing attachments: 1 → 2"));
	assert.ok(missing.attention.some((item) => /Missing attachments: 2 draft attachment\(s\) are missing/.test(item)));
	assert.ok(missing.attention.some((item) => /verify before sending/.test(item)));
	assert.ok(missing.lines.some((line) => line.includes("Missing attachments: 1 → 2")));
	assert.ok(missing.lines.some((line) => line.includes("2 draft attachment(s) are missing")));

	const resolved = buildSessionReturnSummary({
		label: "resumed",
		previous: { attachmentsMissing: 2 },
		current: { attachmentsMissing: 0 },
	});
	assert.ok(resolved.changed.includes("Missing attachments: 2 → 0"));
	assert.deepEqual(resolved.attention, []);
});

test("authorization and background task counts are reported with cross-session hints", () => {
	const authorizations = buildSessionReturnSummary({
		label: "resumed",
		previous: { authorizations: 1 },
		current: { authorizations: 3 },
	});
	assert.deepEqual(authorizations.changed, ["Authorizations: 1 → 3"]);

	const background = buildSessionReturnSummary({
		label: "switched",
		previous: { backgroundRunning: 2, backgroundFinished: 1 },
		current: { backgroundRunning: 0, backgroundFinished: 3 },
	});
	assert.ok(background.changed.includes("Background running: 2 → 0"));
	assert.ok(background.changed.includes("Background finished: 1 → 3"));
	assert.ok(
		background.attention.some((item) => /Background: 2 task\(s\) were running in the previous session/.test(item)),
	);
	assert.ok(
		background.attention.some((item) => /switch back to the original session to view or control them/.test(item)),
	);
	assert.ok(background.lines.some((line) => line.includes("Background running: 2 → 0")));

	const running = buildSessionReturnSummary({
		label: "resumed",
		previous: { backgroundRunning: 1 },
		current: { backgroundRunning: 1 },
	});
	assert.deepEqual(running.changed, []);
	assert.ok(running.attention.some((item) => /1 running task\(s\)/.test(item)));
	assert.ok(running.attention.some((item) => /switch back to the original session/.test(item)));
});

test("external changes and fork/clone/import non-inheritance are flagged as attention items", () => {
	const external = buildSessionReturnSummary({
		label: "reloaded",
		previous: cleanPrevious(),
		current: cleanCurrent(),
		externalChange: true,
	});
	assert.equal(external.attention.length, 1);
	const externalLine = external.attention[0]!;
	assert.match(externalLine, /Session file changed externally/);
	assert.match(externalLine, /verify or reopen/);
	assert.match(externalLine, /no content was rewritten/);
	assert.ok(external.lines.includes(externalLine));
	assert.deepEqual(external.changed, []);

	const noExternal = buildSessionReturnSummary({
		label: "reloaded",
		previous: cleanPrevious(),
		current: cleanCurrent(),
		externalChange: false,
	});
	assert.deepEqual(noExternal.attention, []);

	for (const [label, title] of [
		["forked", "Forked session"],
		["cloned", "Cloned session"],
		["imported", "Imported session"],
	] as const) {
		const result = buildSessionReturnSummary({
			label,
			parentSessionId: "parent-1",
			sessionId: "session-2",
			previous: { draft: true, pendingQuestions: 1, authorizations: 2, backgroundRunning: 1 },
			current: { draft: false, pendingQuestions: 0, authorizations: 0, backgroundRunning: 0 },
		});
		assert.equal(result.lines[0], title);
		const notice = result.attention.find((item) => /not inherited from the parent session/.test(item));
		assert.ok(notice, `${label}: ${result.attention.join(" | ")}`);
		assert.match(notice ?? "", /drafts, pending questions, and authorizations/);
		// Previous-session background hint still appears when switching to a new session.
		assert.ok(result.attention.some((item) => /previous session; switch back to the original session/.test(item)));
	}

	const resumed = buildSessionReturnSummary({ label: "resumed", previous: cleanPrevious(), current: cleanCurrent() });
	assert.deepEqual(resumed.attention, []);
});

test("identity line uses short aliases, shows branch/parent, and never emits absolute paths", () => {
	const result = buildSessionReturnSummary({
		label: "resumed",
		sessionId: "session-123",
		parentSessionId: "parent-9",
		branchLeafId: "leaf-77",
		current: {
			...cleanCurrent(),
			sessionName: "My session",
			goal: {
				text: "Inspect /home/user/secret/project/output.txt then continue",
				phase: "paused",
				roundsStarted: 1,
				maxGoalRounds: 40,
				pauseReason: "waiting on /tmp/secret/run-status.log",
			},
		},
		notes: [
			"Checked /home/user/private/config.json",
			"Token line stays plain",
			"api_key=sk-secret12345678",
			"Bearer abcdefgh12345",
		],
	});
	assert.ok(
		result.lines.includes("Session: My session (session-123) · Parent: parent-9 · Branch: leaf-77"),
		result.lines.join("\n"),
	);
	const formatted = formatSessionReturnSummary(result);
	assert.equal(formatted.includes("/home/user"), false, formatted);
	assert.equal(formatted.includes("/tmp/secret"), false, formatted);
	assert.match(formatted, /\[path\]/);
	assert.ok(formatted.includes("Token line stays plain"));
	assert.equal(formatted.includes("sk-secret12345678"), false, formatted);
	assert.equal(formatted.includes("abcdefgh12345"), false, formatted);
	assert.match(formatted, /\[redacted\]/);

	const rootBranch = buildSessionReturnSummary({
		label: "branch",
		sessionId: "sess-2",
		branchLeafId: null,
	});
	assert.ok(rootBranch.lines.includes("Session: sess-2 · Branch: root"));

	// Session names that look like paths are reduced to a basename alias.
	const pathName = buildSessionReturnSummary({
		label: "resumed",
		current: { ...cleanCurrent(), sessionName: "/home/user/secret/project" },
	});
	assert.equal(formatSessionReturnSummary(pathName).includes("/home/user/secret"), false);
	assert.ok(pathName.lines.some((line) => line.includes("project")));
});

test("control characters, ANSI escapes and long inputs are sanitized and bounded", () => {
	const dirty = buildSessionReturnSummary({
		label: "resumed",
		sessionId: "sess\x1b[31m-1\nbad",
		previous: cleanPrevious(),
		current: {
			...cleanCurrent(),
			sessionName: "name\u0000with\u202econtrol\tchars",
			goal: {
				text: "goal\x1b[32m text\u0007with\nlines",
				phase: "paused",
				roundsStarted: 2,
				maxGoalRounds: 40,
				pauseReason: "reason\x1b[0m line1\nline2\u2028line3",
			},
		},
		notes: ["\x1b[31mred\x1b[0m\nnext\u0000line\u202e", "plain\tnote"],
	});
	const formatted = formatSessionReturnSummary(dirty);
	assert.ok(formatted.includes("red next line"));
	assert.ok(dirty.lines.every((line) => line.length > 0 && !CONTROL_CHARS.test(line)));
	assert.ok(dirty.lines.some((line) => line.includes("goal text with lines")));
	assert.ok(dirty.lines.some((line) => line.includes("reason line1 line2 line3")));

	// Pathological long input stays within 20 lines and 4000 characters.
	const longProvider = "p".repeat(200);
	const longModel = "m".repeat(200);
	const notes = Array.from({ length: 40 }, (_, index) => `note ${index} ${"x".repeat(500)}`);
	const huge = buildSessionReturnSummary({
		label: "resumed",
		sessionId: "s".repeat(300),
		parentSessionId: "par".repeat(200),
		branchLeafId: "leaf".repeat(200),
		previous: {
			model: { provider: longProvider, model: longModel, thinking: "low" },
			thinking: "low",
			todoCounts: { pending: 10, in_progress: 5, completed: 20 },
			goal: { phase: "active", roundsStarted: 1, maxGoalRounds: 40 },
			pendingQuestions: 1,
			draft: false,
			attachmentsMissing: 1,
			authorizations: 1,
			backgroundRunning: 1,
			backgroundFinished: 1,
		},
		current: {
			model: { provider: longProvider, model: longModel, thinking: "high" },
			thinking: "high",
			todoCounts: { pending: 10, in_progress: 5, completed: 20 },
			goal: {
				text: "g".repeat(400),
				phase: "paused",
				roundsStarted: 40,
				maxGoalRounds: 40,
				pauseReason: "r".repeat(400),
			},
			goalArmed: false,
			pendingQuestions: 3,
			draft: true,
			attachmentsMissing: 4,
			authorizations: 5,
			backgroundRunning: 2,
			backgroundFinished: 3,
		},
		notes,
	});
	const hugeFormatted = formatSessionReturnSummary(huge);
	assert.ok(huge.lines.length <= MAX_RETURN_SUMMARY_LINES, `${huge.lines.length} lines`);
	assert.ok(hugeFormatted.length <= MAX_RETURN_SUMMARY_CHARS, `${hugeFormatted.length} chars`);
	assert.ok(huge.lines.includes("… summary truncated"), huge.lines.join("\n"));
	assert.ok(huge.pending.length > 0);
	assert.ok(huge.lines.every((line) => !CONTROL_CHARS.test(line)));
	assert.ok(huge.lines[0] === "Resumed session");
	for (const item of huge.changed) assert.ok(item.length <= 500, String(item.length));
});

test("pure function does not mutate inputs or touch the filesystem", () => {
	mkdirSync(TEST_ROOT, { recursive: true });
	const dir = mkdtempSync(join(TEST_ROOT, "pure-"));
	try {
		const before = readdirSync(dir);
		const input: ReturnSummaryInput = deepFreeze({
			label: "resumed",
			sessionId: "sess-pure",
			previous: deepFreeze({
				model: { provider: "openai", model: "gpt-5", thinking: "low" },
				thinking: "low",
				todoCounts: { pending: 2, completed: 1 },
				goal: { phase: "active", roundsStarted: 1, maxGoalRounds: 40 },
				pendingQuestions: 1,
				draft: true,
				attachmentsMissing: 1,
				authorizations: 2,
				backgroundRunning: 1,
				backgroundFinished: 0,
			}),
			current: deepFreeze({
				model: { provider: "anthropic", model: "claude", thinking: "high" },
				thinking: "high",
				todoCounts: { pending: 1, completed: 2 },
				goal: { text: "Pure goal", phase: "paused", roundsStarted: 2, maxGoalRounds: 40, pauseReason: "x" },
				goalArmed: false,
				pendingQuestions: 2,
				draft: false,
				attachmentsMissing: 2,
				authorizations: 3,
				backgroundRunning: 2,
				backgroundFinished: 1,
			}),
			notes: deepFreeze(["note-a"]),
			externalChange: true,
		});
		const snapshotBefore = JSON.parse(JSON.stringify(input)) as unknown;
		const result: ReturnSummaryResult = buildSessionReturnSummary(input);
		assert.ok(result.lines.length > 0);
		assert.ok(result.changed.length > 0);
		assert.ok(result.pending.length > 0);
		assert.ok(result.attention.length > 0);
		assert.equal(formatSessionReturnSummary(result), result.lines.join("\n"));
		assert.deepEqual(JSON.parse(JSON.stringify(input)), snapshotBefore);
		assert.deepEqual(readdirSync(dir), before);
		assert.equal(Object.isFrozen(input), true);
		assert.throws(() => formatSessionReturnSummary(null as unknown as ReturnSummaryResult), /result/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("return summary module source stays free of runtime filesystem imports", () => {
	const source = readFileSync(fileURLToPath(new URL("../src/session-return-summary.ts", import.meta.url)), "utf8");
	assert.equal(/from\s+"node:(?:fs|child_process|net|http|https)"/.test(source), false);
	assert.equal(/\b(?:writeFile|readFile|mkdir|unlink|renameSync|fetch)\s*\(/.test(source), false);
});
