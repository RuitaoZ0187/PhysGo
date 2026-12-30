import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	COMMAND_NOTICE_LEVELS,
	DENY_PERMISSION_PORT,
	DENY_SANDBOX_PORT,
	DIALOG_ACTIONS,
	INPUT_ORIGINS,
	LIFECYCLE_PHASES,
	PERMISSION_ACTIONS,
	SESSION_BRANCH_REDACTION_REASONS,
	SESSION_LIFECYCLE_ACTIONS,
	TOOL_APPROVAL_STATUSES,
} from "../src/index.ts";

test("dialog actions are the fixed fail-closed decision vocabulary", () => {
	assert.deepEqual([...DIALOG_ACTIONS], ["approve", "deny", "cancel"]);
	assert.ok(DIALOG_ACTIONS.includes("cancel"));
});

test("permission, sandbox and approval contracts default to fail-closed", async () => {
	assert.deepEqual([...PERMISSION_ACTIONS], ["allow", "deny", "ask"]);
	assert.deepEqual(
		[...TOOL_APPROVAL_STATUSES],
		["approved", "denied", "cancelled", "timeout", "unavailable", "error"],
	);
	const permission = await DENY_PERMISSION_PORT.decide({
		toolCallId: "c1",
		toolName: "todo_write",
		input: {},
		sessionId: "s1",
		cwd: "/tmp/workspace",
	});
	assert.equal(permission.action, "deny");
	const sandbox = await DENY_SANDBOX_PORT.prepare({
		toolCallId: "c1",
		toolName: "todo_write",
		input: {},
		sessionId: "s1",
		cwd: "/tmp/workspace",
	});
	assert.equal(sandbox.action, "deny");
	if (sandbox.action === "deny") assert.equal(sandbox.code, "SANDBOX_UNAVAILABLE");
});

test("contracts stay pure: no imports and no package dependencies", () => {
	const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
	assert.equal(/^\s*import\b/m.test(source), false);
	assert.equal(/^\s*export\s+.*\s+from\b/m.test(source), false);
	const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	};
	assert.equal(manifest.dependencies, undefined);
	assert.equal(manifest.devDependencies, undefined);
});

test("Phase 1.0b vocabularies are closed and fail-closed", () => {
	assert.deepEqual([...INPUT_ORIGINS], ["direct-human", "command-handler", "goal-round", "auto-wake", "system"]);
	assert.deepEqual([...COMMAND_NOTICE_LEVELS], ["info", "warning", "error"]);
	assert.deepEqual([...SESSION_LIFECYCLE_ACTIONS], ["tree", "fork", "resume", "shutdown", "abort"]);
	assert.deepEqual(
		[...LIFECYCLE_PHASES],
		[
			"turn_start",
			"agent_before_settle",
			"session_tree",
			"session_fork",
			"session_resume",
			"session_shutdown",
			"session_abort",
			"notification_wake",
		],
	);
	assert.deepEqual(
		[...SESSION_BRANCH_REDACTION_REASONS],
		["hidden", "thinking", "redacted", "encrypted", "image", "signature", "unknown"],
	);
});
