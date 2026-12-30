// Whole-list todo_write tool registration and JSON Schema contract.

import type { TodoItem, ToolExecutionContext, ToolRegistration, ToolResult } from "@physgo/contracts";
import { detailsFromTodos, normalizeTodos } from "./model.ts";

export const TODO_WRITE_TOOL_NAME = "todo_write";

const TODO_STALE_REVISION = "TODO_STALE_REVISION";
const TODO_UNFINISHED_DROPPED = "TODO_UNFINISHED_DROPPED";

const TODO_WRITE_INPUT_KEYS: ReadonlySet<string> = new Set(["todos", "expected_revision", "allow_drop_unfinished"]);

export const TODO_WRITE_PARAMETERS: Readonly<Record<string, unknown>> = {
	type: "object",
	additionalProperties: false,
	properties: {
		todos: {
			type: "array",
			description: "The COMPLETE task list, replacing any previous list.",
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					content: {
						type: "string",
						description: "What the task is — a short imperative line.",
					},
					status: {
						type: "string",
						enum: ["pending", "in_progress", "completed"],
						description: "pending (not started) | in_progress (now) | completed (done).",
					},
					waiting_reason: {
						type: "string",
						enum: ["user", "job", "agent"],
						description:
							"Why an unfinished item is waiting: user (input), job (background/compute), agent (delegated). Not allowed on completed items.",
					},
					related_job_id: {
						type: "string",
						minLength: 1,
						maxLength: 120,
						description: "Optional associated job id (non-empty, at most 120 characters).",
					},
					related_alias: {
						type: "string",
						minLength: 1,
						maxLength: 80,
						pattern: "^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,78}[A-Za-z0-9])?$",
						description: "Optional associated agent alias (safe alias, at most 80 characters).",
					},
				},
				required: ["content", "status"],
			},
		},
		expected_revision: {
			type: "integer",
			minimum: 0,
			description:
				"Revision of the snapshot this replacement is based on (integer >= 0); stale revisions are rejected without changing the list.",
		},
		allow_drop_unfinished: {
			type: "boolean",
			description: "Explicitly allow omitting pending/in_progress items from the replacement (default false).",
		},
	},
	required: ["todos"],
};

export const TODO_WRITE_DESCRIPTION =
	"Track concrete steps of multi-step work. Skip trivial tasks. Mark active steps in_progress (multiple only in parallel), completed promptly. " +
	"Preserve waiting reasons, links and unfinished items. Use the latest expected_revision.";

export interface TodoWriteCurrent {
	readonly todos: readonly TodoItem[];
	readonly revision: number;
}

export interface TodoWriteToolOptions {
	readonly readCurrent?: () => TodoWriteCurrent;
}

export function createTodoWriteTool(options: TodoWriteToolOptions = {}): ToolRegistration {
	return {
		name: TODO_WRITE_TOOL_NAME,
		label: "Todo",
		description: TODO_WRITE_DESCRIPTION,
		promptSnippet: "Update the session task list and progress.",
		parameters: TODO_WRITE_PARAMETERS,
		executionMode: "sequential",
		execute(_context: ToolExecutionContext, input: unknown): ToolResult {
			const params =
				input && typeof input === "object" && !Array.isArray(input)
					? (input as Record<string, unknown>)
					: undefined;
			const extraKeys = params ? Object.keys(params).filter((key) => !TODO_WRITE_INPUT_KEYS.has(key)) : [];
			if (extraKeys.length > 0) {
				throw new Error(`todo_write has unknown field(s): ${extraKeys.join(", ")}`);
			}

			const expectedRevisionRaw = params?.expected_revision;
			if (
				expectedRevisionRaw !== undefined &&
				(typeof expectedRevisionRaw !== "number" ||
					!Number.isSafeInteger(expectedRevisionRaw) ||
					expectedRevisionRaw < 0)
			) {
				throw new Error("todo_write expected_revision must be an integer >= 0");
			}
			const expectedRevision = expectedRevisionRaw as number | undefined;

			const allowDropRaw = params?.allow_drop_unfinished;
			if (allowDropRaw !== undefined && typeof allowDropRaw !== "boolean") {
				throw new Error("todo_write allow_drop_unfinished must be a boolean");
			}
			const allowDrop = allowDropRaw === true;

			const nextTodos = normalizeTodos(params?.todos);
			const current: TodoWriteCurrent = options.readCurrent ? options.readCurrent() : { todos: [], revision: 0 };

			if (expectedRevision !== undefined && expectedRevision !== current.revision) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `${TODO_STALE_REVISION}: expected_revision ${expectedRevision} does not match current revision ${current.revision}; re-read the current todo list and retry.`,
						},
					],
					details: detailsFromTodos(current.todos, current.revision),
				};
			}

			const nextContents = new Set(nextTodos.map((todo) => todo.content));
			const dropped = current.todos.filter(
				(todo) => (todo.status === "pending" || todo.status === "in_progress") && !nextContents.has(todo.content),
			);
			const droppedContents = dropped.map((todo) => todo.content);
			const droppedText = droppedContents.map((content) => JSON.stringify(content)).join(", ");

			if (dropped.length > 0 && !allowDrop) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `${TODO_UNFINISHED_DROPPED}: replacing the list would drop unfinished item(s): ${droppedText}. Keep them in todos or pass allow_drop_unfinished: true to drop them explicitly.`,
						},
					],
					details: {
						...detailsFromTodos(current.todos, current.revision),
						dropped: droppedContents,
					},
				};
			}

			const revision = current.revision + 1;
			const details = detailsFromTodos(nextTodos, revision);
			const counts = details.counts;
			const summary = `Updated todo list: ${counts.pending} pending, ${counts.inProgress} in progress, ${counts.completed} completed.`;
			const text = droppedContents.length > 0 ? `${summary} Dropped unfinished item(s): ${droppedText}.` : summary;
			return {
				content: [{ type: "text", text }],
				details: droppedContents.length > 0 ? { ...details, dropped: droppedContents } : details,
			};
		},
	};
}
