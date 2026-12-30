/**
 * Pure todo-list model: validation, counts, branch reconstruction and plain
 * text formatting. No filesystem, network, configuration or Pi runtime calls.
 */

import type {
	SessionBranchEntry,
	TodoCounts,
	TodoDetails,
	TodoItem,
	TodoStatus,
	TodoWaitingReason,
} from "@physgo/contracts";

const STATUSES: ReadonlySet<string> = new Set(["pending", "in_progress", "completed"]);
const WAITING_REASONS: ReadonlySet<string> = new Set(["user", "job", "agent"]);
const RELATED_JOB_ID_MAX = 120;
const RELATED_ALIAS_MAX = 80;
const SAFE_ALIAS_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

const INPUT_FIELDS = {
	waiting: ["waiting_reason"],
	job: ["related_job_id"],
	alias: ["related_alias"],
} as const;

const STORED_FIELDS = {
	waiting: ["waitingReason", "waiting_reason"],
	job: ["relatedJobId", "related_job_id"],
	alias: ["relatedAlias", "related_alias"],
} as const;

interface TodoFieldKeys {
	readonly waiting: readonly string[];
	readonly job: readonly string[];
	readonly alias: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickField(record: Record<string, unknown>, names: readonly string[], index: number): unknown {
	const present = names.filter((name) => Object.hasOwn(record, name));
	if (present.length > 1) {
		throw new Error(`todos[${index}] has conflicting field(s): ${present.join(", ")}`);
	}
	return present.length === 1 ? record[present[0]] : undefined;
}

function normalizeTodoList(raw: unknown, fields: TodoFieldKeys): TodoItem[] {
	if (!Array.isArray(raw)) throw new Error("todos must be an array");
	const allowedKeys = new Set<string>(["content", "status", ...fields.waiting, ...fields.job, ...fields.alias]);
	const todos: TodoItem[] = [];
	const seen = new Set<string>();
	for (const [index, item] of raw.entries()) {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			throw new Error(`todos[${index}] must be an object with content and status`);
		}
		const record = item as Record<string, unknown>;
		const extraKeys = Object.keys(record).filter((key) => !allowedKeys.has(key));
		if (extraKeys.length > 0) {
			throw new Error(`todos[${index}] has unknown field(s): ${extraKeys.join(", ")}`);
		}
		if (typeof record.content !== "string" || record.content.trim().length === 0) {
			throw new Error(`todos[${index}].content must be a non-empty string`);
		}
		const content = record.content.trim();
		if (seen.has(content)) {
			throw new Error(`todos[${index}].content duplicates ${JSON.stringify(content)}`);
		}
		seen.add(content);
		if (typeof record.status !== "string" || !STATUSES.has(record.status)) {
			throw new Error(`todos[${index}].status must be pending, in_progress, or completed`);
		}
		const status = record.status as TodoStatus;

		const waitingValue = pickField(record, fields.waiting, index);
		let waitingReason: TodoWaitingReason | undefined;
		if (waitingValue !== undefined) {
			if (typeof waitingValue !== "string" || !WAITING_REASONS.has(waitingValue)) {
				throw new Error(`todos[${index}].waiting_reason must be user, job, or agent`);
			}
			if (status === "completed") {
				throw new Error(`todos[${index}].waiting_reason is not allowed for completed items`);
			}
			waitingReason = waitingValue as TodoWaitingReason;
		}

		const jobValue = pickField(record, fields.job, index);
		let relatedJobId: string | undefined;
		if (jobValue !== undefined) {
			if (typeof jobValue !== "string") {
				throw new Error(`todos[${index}].related_job_id must be a non-empty string`);
			}
			const trimmed = jobValue.trim();
			if (trimmed.length === 0) {
				throw new Error(`todos[${index}].related_job_id must be a non-empty string`);
			}
			if (trimmed.length > RELATED_JOB_ID_MAX) {
				throw new Error(`todos[${index}].related_job_id must be at most ${RELATED_JOB_ID_MAX} characters`);
			}
			relatedJobId = trimmed;
		}

		const aliasValue = pickField(record, fields.alias, index);
		let relatedAlias: string | undefined;
		if (aliasValue !== undefined) {
			if (typeof aliasValue !== "string" || aliasValue.length === 0) {
				throw new Error(`todos[${index}].related_alias must be a non-empty string`);
			}
			if (aliasValue.length > RELATED_ALIAS_MAX) {
				throw new Error(`todos[${index}].related_alias must be at most ${RELATED_ALIAS_MAX} characters`);
			}
			if (!SAFE_ALIAS_RE.test(aliasValue)) {
				throw new Error(`todos[${index}].related_alias must be a safe alias using letters, digits, ., _, -`);
			}
			relatedAlias = aliasValue;
		}

		todos.push({
			content,
			status,
			...(waitingReason !== undefined ? { waitingReason } : {}),
			...(relatedJobId !== undefined ? { relatedJobId } : {}),
			...(relatedAlias !== undefined ? { relatedAlias } : {}),
		});
	}
	return todos;
}

export function countsOf(todos: readonly TodoItem[]): TodoCounts {
	return {
		pending: todos.filter((todo) => todo.status === "pending").length,
		inProgress: todos.filter((todo) => todo.status === "in_progress").length,
		completed: todos.filter((todo) => todo.status === "completed").length,
	};
}

/**
 * Validate and canonicalize the complete replacement list supplied by the
 * model (snake_case fields). Throws a plain Error with a stable,
 * model-readable message on any invalid input.
 */
export function normalizeTodos(raw: unknown): TodoItem[] {
	return normalizeTodoList(raw, INPUT_FIELDS);
}

export function detailsFromTodos(todos: readonly TodoItem[], revision?: number): TodoDetails {
	const details: TodoDetails = {
		todos: todos.map((todo) => ({ ...todo })),
		counts: countsOf(todos),
	};
	if (revision !== undefined) return { ...details, revision };
	return details;
}

/** Decode persisted tool-result details; malformed snapshots are ignored. */
export function detailsFromResult(value: unknown): TodoDetails | undefined {
	if (!isRecord(value)) return undefined;
	const record = value;
	if (!Array.isArray(record.todos)) return undefined;
	let revision: number | undefined;
	if (record.revision !== undefined) {
		if (typeof record.revision !== "number" || !Number.isSafeInteger(record.revision) || record.revision < 0) {
			return undefined;
		}
		revision = record.revision;
	}
	try {
		return detailsFromTodos(normalizeTodoList(record.todos, STORED_FIELDS), revision);
	} catch {
		return undefined;
	}
}

export interface TodoSnapshot {
	readonly todos: TodoItem[];
	readonly revision: number;
}

/**
 * Reconstruct the latest successful todo_write snapshot on the active branch.
 * Failed results, other tools and malformed details are ignored. A valid
 * snapshot without a stored revision is treated as revision 1; no snapshot at
 * all is revision 0 with an empty list.
 */
export function reconstructTodoSnapshot(branch: readonly SessionBranchEntry[] | undefined | null): TodoSnapshot {
	if (!Array.isArray(branch)) return { todos: [], revision: 0 };
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index];
		if (!entry || entry.type !== "message") continue;
		const message = entry.message;
		if (!message || message.role !== "toolResult" || message.toolName !== "todo_write") continue;
		if (message.isError === true) continue;
		const details = detailsFromResult(message.details);
		if (details) {
			return {
				todos: details.todos.map((todo) => ({ ...todo })),
				revision: details.revision ?? 1,
			};
		}
	}
	return { todos: [], revision: 0 };
}

/** Back-compatible todos-only branch reconstruction. */
export function reconstructTodos(branch: readonly SessionBranchEntry[] | undefined | null): TodoItem[] {
	return reconstructTodoSnapshot(branch).todos;
}

function annotationForTodo(todo: TodoItem): string {
	const parts: string[] = [];
	if (todo.waitingReason !== undefined) parts.push(`waiting: ${todo.waitingReason}`);
	if (todo.relatedJobId !== undefined) parts.push(`job: ${todo.relatedJobId}`);
	if (todo.relatedAlias !== undefined) parts.push(`alias: ${todo.relatedAlias}`);
	return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

export function formatPlainTodos(todos: readonly TodoItem[]): string {
	if (todos.length === 0) return "No todos.";
	return todos
		.map((todo) => {
			const mark = todo.status === "completed" ? "[x]" : todo.status === "in_progress" ? "[~]" : "[ ]";
			return `${mark} ${todo.content}${annotationForTodo(todo)}`;
		})
		.join("\n");
}
