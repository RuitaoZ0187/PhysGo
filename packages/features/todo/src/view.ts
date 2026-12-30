// Minimal headless todo view model for future sidebar/panel rendering.

import type { TodoItem, TodoMarker, TodoStatus, TodoView, TodoViewItem } from "@physgo/contracts";
import { countsOf, formatPlainTodos } from "./model.ts";

export function markerForStatus(status: TodoStatus): TodoMarker {
	if (status === "completed") return "✓";
	if (status === "in_progress") return "◐";
	return "○";
}

export function buildTodoView(todos: readonly TodoItem[]): TodoView {
	const counts = countsOf(todos);
	const visible = todos.length > 0;
	const items: TodoViewItem[] = todos.map((todo) => ({
		content: todo.content,
		status: todo.status,
		marker: markerForStatus(todo.status),
		...(todo.waitingReason !== undefined ? { waitingReason: todo.waitingReason } : {}),
		...(todo.relatedJobId !== undefined ? { relatedJobId: todo.relatedJobId } : {}),
		...(todo.relatedAlias !== undefined ? { relatedAlias: todo.relatedAlias } : {}),
	}));
	return {
		visible,
		counts,
		total: todos.length,
		heading: visible ? `Todos ${counts.completed}/${todos.length} · ${counts.inProgress} in progress` : "",
		items,
		plainText: formatPlainTodos(todos),
	};
}
