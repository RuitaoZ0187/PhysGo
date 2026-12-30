import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
	FeatureContext,
	PermissionPort,
	SandboxPort,
	SessionBranchEntry,
	SessionPort,
	TodoDetails,
	TodoItem,
	ToolExecutionContext,
	ToolRegistration,
} from "@physgo/contracts";
import { createRuntime } from "@physgo/runtime";
import {
	buildTodoView,
	countsOf,
	createTodoFeature,
	createTodoWriteTool,
	detailsFromResult,
	detailsFromTodos,
	formatPlainTodos,
	normalizeTodos,
	readTodoSnapshot,
	readTodos,
	reconstructTodoSnapshot,
	reconstructTodos,
	TODO_FEATURE_ID,
	TODO_WRITE_PARAMETERS,
	TODO_WRITE_TOOL_NAME,
} from "../src/index.ts";

const ALLOW_PERMISSION: PermissionPort = {
	decide() {
		return { action: "allow", code: "ALLOW_TEST" };
	},
};

const ALLOW_SANDBOX: SandboxPort = {
	prepare(request) {
		return {
			action: "allow",
			context: {
				mode: "workspace-write",
				workspace: request.cwd,
				writableRoots: [request.cwd],
			},
		};
	},
};

function executionContext(): ToolExecutionContext {
	return {
		toolCallId: "call-1",
		sessionId: "session-1",
		cwd: "/tmp/fake-workspace",
		sandbox: {
			mode: "workspace-write",
			workspace: "/tmp/fake-workspace",
			writableRoots: ["/tmp/fake-workspace"],
		},
	};
}

function todoResultEntry(
	id: string,
	parentId: string | null,
	details: unknown,
	options: { readonly isError?: boolean; readonly toolName?: string } = {},
): SessionBranchEntry {
	return {
		id,
		parentId,
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: `call-${id}`,
			toolName: options.toolName ?? "todo_write",
			...(options.isError === true ? { isError: true } : {}),
			details,
		},
	};
}

function commitTodoSuccess(
	state: { current: { todos: TodoItem[]; revision: number } },
	result: { isError?: boolean; details?: unknown },
): void {
	assert.notEqual(result.isError, true);
	const details = result.details as TodoDetails;
	assert.ok(details && typeof details.revision === "number");
	state.current = {
		todos: details.todos.map((todo) => ({ ...todo })),
		revision: details.revision,
	};
}

test("normalizeTodos validates and canonicalizes whole-list replacement", () => {
	assert.deepEqual(
		normalizeTodos([
			{ content: "  step one  ", status: "pending" },
			{ content: "step two", status: "in_progress" },
			{ content: "step three", status: "in_progress" },
			{ content: "step four", status: "completed" },
		]),
		[
			{ content: "step one", status: "pending" },
			{ content: "step two", status: "in_progress" },
			{ content: "step three", status: "in_progress" },
			{ content: "step four", status: "completed" },
		],
	);
	assert.deepEqual(normalizeTodos([]), []);
	const badCases: Array<[unknown, RegExp]> = [
		[null, /todos must be an array/],
		[{}, /todos must be an array/],
		[[null], /must be an object/],
		[[[]], /must be an object/],
		[[{ content: "", status: "pending" }], /non-empty string/],
		[[{ content: "   ", status: "pending" }], /non-empty string/],
		[[{ content: "a", status: "pending", extra: 1 }], /unknown field/],
		[[{ content: "a", status: "bogus" }], /status must be/],
		[
			[
				{ content: "a", status: "pending" },
				{ content: " a ", status: "completed" },
			],
			/duplicates/,
		],
	];
	for (const [raw, pattern] of badCases) {
		assert.throws(() => normalizeTodos(raw), pattern);
	}
	assert.deepEqual(countsOf([{ content: "a", status: "completed" }]), {
		pending: 0,
		inProgress: 0,
		completed: 1,
	});
});

test("normalizeTodos accepts waiting/related fields with strict validation", () => {
	const maxJobId = "j".repeat(120);
	const maxAlias = `a${"b".repeat(78)}c`;
	assert.equal(maxJobId.length, 120);
	assert.equal(maxAlias.length, 80);
	assert.deepEqual(
		normalizeTodos([
			{ content: " wait user ", status: "pending", waiting_reason: "user" },
			{
				content: "wait job",
				status: "in_progress",
				waiting_reason: "job",
				related_job_id: `  ${maxJobId}  `,
			},
			{
				content: "wait agent",
				status: "pending",
				waiting_reason: "agent",
				related_alias: maxAlias,
			},
			{ content: "done", status: "completed", related_job_id: "job-1", related_alias: "worker-1" },
		]),
		[
			{ content: "wait user", status: "pending", waitingReason: "user" },
			{
				content: "wait job",
				status: "in_progress",
				waitingReason: "job",
				relatedJobId: maxJobId,
			},
			{
				content: "wait agent",
				status: "pending",
				waitingReason: "agent",
				relatedAlias: maxAlias,
			},
			{ content: "done", status: "completed", relatedJobId: "job-1", relatedAlias: "worker-1" },
		],
	);

	const badCases: Array<[unknown, RegExp]> = [
		[[{ content: "a", status: "completed", waiting_reason: "user" }], /waiting_reason.*completed|completed/i],
		[[{ content: "a", status: "pending", waiting_reason: "bogus" }], /waiting_reason/],
		[[{ content: "a", status: "pending", waiting_reason: "" }], /waiting_reason/],
		[[{ content: "a", status: "pending", waiting_reason: 1 }], /waiting_reason/],
		[[{ content: "a", status: "pending", waitingReason: "user" }], /unknown field/],
		[[{ content: "a", status: "pending", related_job_id: "" }], /related_job_id/],
		[[{ content: "a", status: "pending", related_job_id: "   " }], /related_job_id/],
		[[{ content: "a", status: "pending", related_job_id: 42 }], /related_job_id/],
		[[{ content: "a", status: "pending", related_job_id: "j".repeat(121) }], /related_job_id/],
		[[{ content: "a", status: "pending", related_alias: "" }], /related_alias/],
		[[{ content: "a", status: "pending", related_alias: "   " }], /related_alias/],
		[[{ content: "a", status: "pending", related_alias: 42 }], /related_alias/],
		[[{ content: "a", status: "pending", related_alias: "b".repeat(81) }], /related_alias/],
		[[{ content: "a", status: "pending", related_alias: "bad alias!" }], /related_alias/],
		[[{ content: "a", status: "pending", related_alias: "-bad" }], /related_alias/],
		[[{ content: "a", status: "pending", relatedAlias: "worker-1" }], /unknown field/],
	];
	for (const [raw, pattern] of badCases) {
		assert.throws(() => normalizeTodos(raw), pattern);
	}
});

test("reconstructTodos uses latest valid todo_write result on the branch", () => {
	const branch: SessionBranchEntry[] = [
		{
			id: "e1",
			parentId: null,
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "todo_write",
				details: { todos: [{ content: "old", status: "pending" }] },
			},
		},
		{
			id: "e2",
			parentId: "e1",
			type: "message",
			message: { role: "assistant" },
		},
		{
			id: "e3",
			parentId: "e2",
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c2",
				toolName: "todo_write",
				details: {
					todos: [
						{ content: "new", status: "completed" },
						{ content: "next", status: "in_progress" },
					],
				},
			},
		},
		{
			id: "e4",
			parentId: "e3",
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c3",
				toolName: "todo_write",
				details: { todos: [{ content: "", status: "pending" }] },
			},
		},
		{
			id: "e4b",
			parentId: "e4",
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c3b",
				toolName: "todo_write",
				isError: true,
				details: { todos: [{ content: "stale-after-failure", status: "pending" }] },
			},
		},
		{
			id: "e5",
			parentId: "e4b",
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c4",
				toolName: "read",
				details: { todos: [{ content: "ignore", status: "pending" }] },
			},
		},
		{ id: "e6", parentId: "e5", type: "custom", customType: "todo-state", data: { todos: [] } },
	];
	assert.deepEqual(reconstructTodos(branch), [
		{ content: "new", status: "completed" },
		{ content: "next", status: "in_progress" },
	]);
	assert.deepEqual(
		reconstructTodos([
			{
				id: "failed-only",
				parentId: null,
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "cf",
					toolName: "todo_write",
					isError: true,
					details: { todos: [{ content: "stale", status: "pending" }] },
				},
			},
		]),
		[],
	);
	assert.deepEqual(reconstructTodos([]), []);
	assert.deepEqual(reconstructTodos(null), []);
	assert.equal(
		formatPlainTodos([
			{ content: "a", status: "pending" },
			{ content: "b", status: "in_progress" },
			{ content: "c", status: "completed" },
		]),
		"[ ] a\n[~] b\n[x] c",
	);
	assert.equal(formatPlainTodos([]), "No todos.");
	assert.deepEqual(detailsFromResult({ todos: [{ content: "a", status: "completed" }] })?.counts, {
		pending: 0,
		inProgress: 0,
		completed: 1,
	});
	assert.equal(detailsFromResult({ todos: "bad" }), undefined);
});

test("reconstructTodoSnapshot returns todos, revision and ignores failed/malformed snapshots", () => {
	const branch: SessionBranchEntry[] = [
		todoResultEntry("r1", null, {
			todos: [{ content: "old", status: "pending", waitingReason: "user" }],
			revision: 1,
		}),
		todoResultEntry("r2", "r1", {
			todos: [
				{ content: "running", status: "in_progress", waitingReason: "job", relatedJobId: "job-9" },
				{ content: "waiting", status: "pending", waitingReason: "agent", relatedAlias: "worker-2" },
			],
			revision: 2,
		}),
		todoResultEntry("r3", "r2", { todos: [{ content: "bad revision", status: "pending" }], revision: "3" }),
		todoResultEntry("r4", "r3", { todos: [{ content: "negative revision", status: "pending" }], revision: -1 }),
		todoResultEntry(
			"r5",
			"r4",
			{ todos: [{ content: "error result", status: "pending" }], revision: 9 },
			{ isError: true },
		),
		todoResultEntry(
			"r6",
			"r5",
			{ todos: [{ content: "other tool", status: "pending" }], revision: 9 },
			{ toolName: "read" },
		),
		todoResultEntry("r7", "r6", {
			todos: [{ content: "bad alias", status: "pending", relatedAlias: "bad alias!" }],
			revision: 9,
		}),
	];
	assert.deepEqual(reconstructTodoSnapshot(branch), {
		todos: [
			{ content: "running", status: "in_progress", waitingReason: "job", relatedJobId: "job-9" },
			{ content: "waiting", status: "pending", waitingReason: "agent", relatedAlias: "worker-2" },
		],
		revision: 2,
	});
	assert.deepEqual(reconstructTodos(branch), reconstructTodoSnapshot(branch).todos);
	assert.deepEqual(
		reconstructTodoSnapshot([
			todoResultEntry("legacy", null, { todos: [{ content: "legacy item", status: "completed" }] }),
		]),
		{ todos: [{ content: "legacy item", status: "completed" }], revision: 1 },
	);
	assert.deepEqual(reconstructTodoSnapshot([todoResultEntry("conflict", null, { todos: [] }, { isError: true })]), {
		todos: [],
		revision: 0,
	});
	assert.deepEqual(reconstructTodoSnapshot([]), { todos: [], revision: 0 });
	assert.deepEqual(reconstructTodoSnapshot(null), { todos: [], revision: 0 });
	assert.deepEqual(detailsFromResult({ todos: [], revision: 4 })?.revision, 4);
	assert.equal(detailsFromResult({ todos: [], revision: -1 }), undefined);
});

test("todo view and plain text display waiting/related annotations", () => {
	const todos: TodoItem[] = [
		{ content: "wait user", status: "pending", waitingReason: "user" },
		{ content: "wait job", status: "in_progress", waitingReason: "job", relatedJobId: "job-42" },
		{
			content: "wait agent",
			status: "pending",
			waitingReason: "agent",
			relatedAlias: "worker-1",
		},
		{ content: "done link", status: "completed", relatedJobId: "job-7", relatedAlias: "reviewer-2" },
	];
	assert.equal(
		formatPlainTodos(todos),
		[
			"[ ] wait user (waiting: user)",
			"[~] wait job (waiting: job, job: job-42)",
			"[ ] wait agent (waiting: agent, alias: worker-1)",
			"[x] done link (job: job-7, alias: reviewer-2)",
		].join("\n"),
	);
	const view = buildTodoView(todos);
	assert.equal(view.visible, true);
	assert.equal(view.heading, "Todos 1/4 · 1 in progress");
	assert.deepEqual(view.counts, { pending: 2, inProgress: 1, completed: 1 });
	assert.deepEqual(view.items, [
		{ content: "wait user", status: "pending", marker: "○", waitingReason: "user" },
		{
			content: "wait job",
			status: "in_progress",
			marker: "◐",
			waitingReason: "job",
			relatedJobId: "job-42",
		},
		{
			content: "wait agent",
			status: "pending",
			marker: "○",
			waitingReason: "agent",
			relatedAlias: "worker-1",
		},
		{
			content: "done link",
			status: "completed",
			marker: "✓",
			relatedJobId: "job-7",
			relatedAlias: "reviewer-2",
		},
	]);
	assert.equal(view.plainText, formatPlainTodos(todos));
});

test("todo view model stays headless and reflects counts, markers and empty state", () => {
	const empty = buildTodoView([]);
	assert.equal(empty.visible, false);
	assert.equal(empty.heading, "");
	assert.equal(empty.total, 0);
	assert.deepEqual(empty.items, []);
	assert.equal(empty.plainText, "No todos.");

	const view = buildTodoView([
		{ content: "pending item", status: "pending" },
		{ content: "active item", status: "in_progress" },
		{ content: "done item", status: "completed" },
	]);
	assert.equal(view.visible, true);
	assert.equal(view.total, 3);
	assert.equal(view.heading, "Todos 1/3 · 1 in progress");
	assert.deepEqual(view.items, [
		{ content: "pending item", status: "pending", marker: "○" },
		{ content: "active item", status: "in_progress", marker: "◐" },
		{ content: "done item", status: "completed", marker: "✓" },
	]);
	assert.equal(view.plainText, "[ ] pending item\n[~] active item\n[x] done item");
});

test("todo_write tool contract executes whole-list replacement and rejects invalid input", async () => {
	const tool = createTodoWriteTool();
	assert.equal(tool.name, TODO_WRITE_TOOL_NAME);
	assert.equal(tool.label, "Todo");
	assert.equal(tool.executionMode, "sequential");
	assert.equal(tool.parameters, TODO_WRITE_PARAMETERS);
	assert.equal(tool.parameters.type, "object");
	assert.equal(tool.parameters.additionalProperties, false);
	const topProperties = TODO_WRITE_PARAMETERS.properties as Record<string, any>;
	const itemSchema = topProperties.todos.items as Record<string, any>;
	assert.equal(itemSchema.additionalProperties, false);
	assert.deepEqual(itemSchema.properties.waiting_reason.enum, ["user", "job", "agent"]);
	assert.equal(itemSchema.properties.related_job_id.type, "string");
	assert.equal(itemSchema.properties.related_job_id.minLength, 1);
	assert.equal(itemSchema.properties.related_job_id.maxLength, 120);
	assert.equal(itemSchema.properties.related_alias.type, "string");
	assert.equal(itemSchema.properties.related_alias.minLength, 1);
	assert.equal(itemSchema.properties.related_alias.maxLength, 80);
	assert.equal(typeof itemSchema.properties.related_alias.pattern, "string");
	assert.equal(topProperties.expected_revision.type, "integer");
	assert.equal(topProperties.expected_revision.minimum, 0);
	assert.equal(topProperties.allow_drop_unfinished.type, "boolean");

	const result = await tool.execute(executionContext(), {
		todos: [
			{ content: "step one", status: "pending" },
			{ content: "step two", status: "in_progress" },
		],
	});
	assert.equal(result.content[0]?.text, "Updated todo list: 1 pending, 1 in progress, 0 completed.");
	assert.deepEqual(result.details, {
		todos: [
			{ content: "step one", status: "pending" },
			{ content: "step two", status: "in_progress" },
		],
		counts: { pending: 1, inProgress: 1, completed: 0 },
		revision: 1,
	});
	assert.deepEqual(
		detailsFromTodos(
			[
				{ content: "step one", status: "pending" },
				{ content: "step two", status: "in_progress" },
			],
			1,
		),
		result.details,
	);
	assert.equal(detailsFromTodos([{ content: "a", status: "pending" }]).revision, undefined);
	assert.equal("revision" in detailsFromTodos([{ content: "a", status: "pending" }]), false);
	assert.throws(
		() => tool.execute(executionContext(), { todos: [{ content: "", status: "pending" }] }),
		/non-empty string/,
	);
	assert.throws(() => tool.execute(executionContext(), {}), /todos must be an array/);
	assert.throws(() => tool.execute(executionContext(), { todos: [], extra: "unknown" }), /unknown field\(s\): extra/);
	assert.throws(() => tool.execute(executionContext(), { todos: [], expected_revision: -1 }), /expected_revision/);
	assert.throws(() => tool.execute(executionContext(), { todos: [], expected_revision: 1.5 }), /expected_revision/);
	assert.throws(() => tool.execute(executionContext(), { todos: [], expected_revision: "1" }), /expected_revision/);
	assert.throws(
		() => tool.execute(executionContext(), { todos: [], allow_drop_unfinished: "yes" }),
		/allow_drop_unfinished/,
	);

	const cleared = await tool.execute(executionContext(), { todos: [] });
	assert.equal(cleared.content[0]?.text, "Updated todo list: 0 pending, 0 in progress, 0 completed.");
	assert.deepEqual(cleared.details, {
		todos: [],
		counts: { pending: 0, inProgress: 0, completed: 0 },
		revision: 1,
	});
});

test("todo_write increments revision and rejects stale expected_revision without changing state", async () => {
	const state = {
		current: {
			todos: [{ content: "keep", status: "pending" }] as TodoItem[],
			revision: 2,
		},
	};
	const tool = createTodoWriteTool({
		readCurrent: () => ({ todos: state.current.todos, revision: state.current.revision }),
	});

	const stale = await tool.execute(executionContext(), {
		todos: [{ content: "replacement", status: "pending" }],
		expected_revision: 1,
	});
	assert.equal(stale.isError, true);
	assert.equal(stale.content[0]?.text.includes("TODO_STALE_REVISION"), true);
	assert.equal(stale.content[0]?.text.includes("replacement"), false);
	assert.equal((stale.details as TodoDetails).revision, 2);
	assert.deepEqual(state.current, {
		todos: [{ content: "keep", status: "pending" }],
		revision: 2,
	});

	const ok = await tool.execute(executionContext(), {
		todos: [{ content: "keep", status: "in_progress", waiting_reason: "job", related_job_id: "job-1" }],
		expected_revision: 2,
	});
	assert.notEqual(ok.isError, true);
	assert.equal(ok.content[0]?.text, "Updated todo list: 0 pending, 1 in progress, 0 completed.");
	assert.deepEqual(ok.details, {
		todos: [
			{
				content: "keep",
				status: "in_progress",
				waitingReason: "job",
				relatedJobId: "job-1",
			},
		],
		counts: { pending: 0, inProgress: 1, completed: 0 },
		revision: 3,
	});
	commitTodoSuccess(state, ok);
	assert.equal(state.current.revision, 3);

	const repeatedStale = await tool.execute(executionContext(), {
		todos: [{ content: "keep", status: "completed" }],
		expected_revision: 2,
	});
	assert.equal(repeatedStale.isError, true);
	assert.equal(repeatedStale.content[0]?.text.includes("TODO_STALE_REVISION"), true);
	assert.deepEqual(state.current, {
		todos: [
			{
				content: "keep",
				status: "in_progress",
				waitingReason: "job",
				relatedJobId: "job-1",
			},
		],
		revision: 3,
	});

	const next = await tool.execute(executionContext(), {
		todos: [{ content: "keep", status: "completed" }],
		expected_revision: 3,
	});
	assert.notEqual(next.isError, true);
	assert.equal((next.details as TodoDetails).revision, 4);
});

test("todo_write rejects dropping unfinished items by default and allows explicit drop", async () => {
	const state = {
		current: {
			todos: [
				{ content: "done", status: "completed" },
				{ content: "pending a", status: "pending", waitingReason: "job", relatedJobId: "job-1" },
				{ content: "active b", status: "in_progress" },
			] as TodoItem[],
			revision: 4,
		},
	};
	const tool = createTodoWriteTool({
		readCurrent: () => ({ todos: state.current.todos, revision: state.current.revision }),
	});

	// Omitting an already completed item is allowed.
	const omitCompleted = await tool.execute(executionContext(), {
		todos: [
			{ content: "pending a", status: "pending", waiting_reason: "job", related_job_id: "job-1" },
			{ content: "active b", status: "in_progress" },
		],
		expected_revision: 4,
	});
	assert.notEqual(omitCompleted.isError, true);
	assert.equal((omitCompleted.details as TodoDetails).revision, 5);
	assert.deepEqual((omitCompleted.details as TodoDetails).todos, [
		{ content: "pending a", status: "pending", waitingReason: "job", relatedJobId: "job-1" },
		{ content: "active b", status: "in_progress" },
	]);
	commitTodoSuccess(state, omitCompleted);

	// Omitting a pending item without explicit permission is rejected; state is unchanged.
	const dropped = await tool.execute(executionContext(), {
		todos: [{ content: "active b", status: "in_progress" }],
		expected_revision: 5,
	});
	assert.equal(dropped.isError, true);
	assert.equal(dropped.content[0]?.text.includes("TODO_UNFINISHED_DROPPED"), true);
	assert.equal(dropped.content[0]?.text.includes("pending a"), true);
	assert.equal((dropped.details as TodoDetails).revision, 5);
	assert.deepEqual((dropped.details as { dropped?: string[] }).dropped, ["pending a"]);
	assert.deepEqual(state.current, {
		todos: [
			{ content: "pending a", status: "pending", waitingReason: "job", relatedJobId: "job-1" },
			{ content: "active b", status: "in_progress" },
		],
		revision: 5,
	});

	// Omitting in_progress is also protected by default.
	const droppedActive = await tool.execute(executionContext(), {
		todos: [{ content: "pending a", status: "pending", waiting_reason: "job", related_job_id: "job-1" }],
		expected_revision: 5,
	});
	assert.equal(droppedActive.isError, true);
	assert.equal(droppedActive.content[0]?.text.includes("TODO_UNFINISHED_DROPPED"), true);
	assert.equal(droppedActive.content[0]?.text.includes("active b"), true);

	// Explicit allow_drop_unfinished permits the drop and records it.
	const allowed = await tool.execute(executionContext(), {
		todos: [{ content: "active b", status: "in_progress" }],
		expected_revision: 5,
		allow_drop_unfinished: true,
	});
	assert.notEqual(allowed.isError, true);
	assert.equal((allowed.details as TodoDetails).revision, 6);
	assert.deepEqual((allowed.details as { dropped?: string[] }).dropped, ["pending a"]);
	assert.equal(allowed.content[0]?.text.includes("pending a"), true);
	assert.deepEqual((allowed.details as TodoDetails).todos, [{ content: "active b", status: "in_progress" }]);
});

test("todo feature registers todo_write and clears it on disposal", () => {
	const tools: ToolRegistration[] = [];
	const unsubscribers: Array<() => void> = [];
	const session: SessionPort = {
		id: "session-1",
		generation: 1,
		cwd: "/tmp/fake-workspace",
		getBranch: () => [],
		appendCustomEntry: () => {
			throw new Error("todo_write must not append session entries");
		},
		subscribe: () => () => {},
		prompt: async () => {},
		abort: async () => {},
	};
	const context = {
		session,
		events: { subscribe: () => () => {} },
		tools: {
			register(tool: ToolRegistration) {
				tools.push(tool);
				const unsubscribe = () => {
					const index = tools.indexOf(tool);
					if (index !== -1) tools.splice(index, 1);
				};
				unsubscribers.push(unsubscribe);
				return unsubscribe;
			},
			list: () => tools,
		},
		commands: { register: () => () => {}, list: () => [] },
		decisions: {
			request: async (request: { requestId: string }) => ({
				requestId: request.requestId,
				action: "cancel" as const,
			}),
		},
	} satisfies FeatureContext;
	const feature = createTodoFeature();
	assert.equal(feature.id, TODO_FEATURE_ID);
	feature.register(context);
	assert.deepEqual(
		tools.map((tool) => tool.name),
		["todo_write"],
	);
	assert.deepEqual(readTodos(session), []);
	for (const unsubscribe of unsubscribers) unsubscribe();
	assert.deepEqual(tools, []);
});

test("todo feature tool reads current snapshot revision from the session branch", async () => {
	let branch: SessionBranchEntry[] = [
		todoResultEntry("seed", null, {
			todos: [{ content: "existing", status: "pending" }],
			revision: 3,
		}),
	];
	const tools: ToolRegistration[] = [];
	const session: SessionPort = {
		id: "session-1",
		generation: 1,
		cwd: "/tmp/fake-workspace",
		getBranch: () => branch,
		appendCustomEntry: () => {
			throw new Error("todo_write must not append session entries");
		},
		subscribe: () => () => {},
		prompt: async () => {},
		abort: async () => {},
	};
	const context = {
		session,
		events: { subscribe: () => () => {} },
		tools: {
			register(tool: ToolRegistration) {
				tools.push(tool);
				return () => {
					const index = tools.indexOf(tool);
					if (index !== -1) tools.splice(index, 1);
				};
			},
			list: () => tools,
		},
		commands: { register: () => () => {}, list: () => [] },
		decisions: {
			request: async (request: { requestId: string }) => ({
				requestId: request.requestId,
				action: "cancel" as const,
			}),
		},
	} satisfies FeatureContext;
	createTodoFeature().register(context);
	const tool = tools[0];
	assert.ok(tool);
	assert.deepEqual(readTodoSnapshot(session), {
		todos: [{ content: "existing", status: "pending" }],
		revision: 3,
	});

	const stale = await tool.execute(executionContext(), {
		todos: [{ content: "existing", status: "in_progress" }],
		expected_revision: 2,
	});
	assert.equal(stale.isError, true);
	assert.equal(stale.content[0]?.text.includes("TODO_STALE_REVISION"), true);

	const ok = await tool.execute(executionContext(), {
		todos: [{ content: "existing", status: "in_progress", waiting_reason: "job", related_job_id: "job-3" }],
		expected_revision: 3,
	});
	assert.notEqual(ok.isError, true);
	assert.equal((ok.details as TodoDetails).revision, 4);
	branch = [
		...branch,
		{
			id: "next",
			parentId: "seed",
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call-next",
				toolName: "todo_write",
				details: ok.details,
			},
		},
	];
	assert.deepEqual(readTodoSnapshot(session), {
		todos: [
			{
				content: "existing",
				status: "in_progress",
				waitingReason: "job",
				relatedJobId: "job-3",
			},
		],
		revision: 4,
	});

	// A duplicate write based on the pre-write revision is rejected against the persisted snapshot.
	const repeated = await tool.execute(executionContext(), {
		todos: [{ content: "existing", status: "completed" }],
		expected_revision: 3,
	});
	assert.equal(repeated.isError, true);
	assert.equal(repeated.content[0]?.text.includes("TODO_STALE_REVISION"), true);
	assert.equal(readTodoSnapshot(session).revision, 4);
});

test("runtime persists todo_write results on the session branch and reconstructs them", async () => {
	const dir = mkdtempSync(join(tmpdir(), "physgo-todo-runtime-"));
	try {
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "faux-key" } }));
		const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
		const modelRuntime = await ModelRuntime.create({
			authPath: join(dir, "auth.json"),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		await modelRuntime.refresh({ allowNetwork: false });
		const model = modelRuntime.getModel("faux", "faux-1");
		assert.ok(model);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"todo_write",
						{
							todos: [
								{ content: "step one", status: "in_progress" },
								{ content: "step two", status: "pending" },
							],
						},
						{ id: "call-todo-1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [createTodoFeature()],
			permissionPort: ALLOW_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			session: {
				modelRuntime,
				model,
				thinkingLevel: "off",
				tools: ["todo_write"],
			},
		});
		try {
			assert.deepEqual(runtime.activeToolNames, ["todo_write"]);
			await runtime.session.prompt("plan the work");
			assert.deepEqual(readTodos(runtime.session), [
				{ content: "step one", status: "in_progress" },
				{ content: "step two", status: "pending" },
			]);
			const branch = runtime.session.getBranch();
			const toolResult = [...branch]
				.reverse()
				.find(
					(entry) =>
						entry.type === "message" &&
						entry.message?.role === "toolResult" &&
						entry.message.toolName === "todo_write",
				);
			assert.ok(toolResult?.message?.details);
			assert.equal((toolResult.message.details as TodoDetails).revision, 1);
			assert.deepEqual(reconstructTodoSnapshot(runtime.session.getBranch()), {
				todos: [
					{ content: "step one", status: "in_progress" },
					{ content: "step two", status: "pending" },
				],
				revision: 1,
			});
			assert.deepEqual(buildTodoView(readTodos(runtime.session)).heading, "Todos 0/2 · 1 in progress");

			const customId = runtime.session.appendCustomEntry("todo-test", { note: "branch-write" });
			assert.ok(customId.length > 0);
			const customEntry = runtime.session.getBranch().at(-1);
			assert.equal(customEntry?.type, "custom");
			assert.equal(customEntry?.customType, "todo-test");
			assert.deepEqual(customEntry?.data, { note: "branch-write" });
			assert.deepEqual(readTodos(runtime.session), [
				{ content: "step one", status: "in_progress" },
				{ content: "step two", status: "pending" },
			]);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
