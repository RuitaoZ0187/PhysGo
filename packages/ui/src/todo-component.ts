import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { TodoItem } from "@physgo/contracts";
import { countsOf } from "@physgo/todo";
import { scopedTheme, type Theme } from "./native-theme.ts";

/** Full-screen inline checklist opened by /todos in the TUI. */
export class TodoListComponent {
	private readonly todos: readonly TodoItem[];
	private readonly theme: Theme;
	private readonly onClose: () => void;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(todos: readonly TodoItem[], theme: Theme, onClose: () => void) {
		this.todos = todos;
		this.theme = scopedTheme(theme, "todo");
		this.onClose = onClose;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.onClose();
		}
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const th = this.theme;
		const lines: string[] = [];
		lines.push("");
		const title = th.fg("accent", " Todos ");
		const headerLine =
			th.fg("borderMuted", "─".repeat(3)) + title + th.fg("borderMuted", "─".repeat(Math.max(0, width - 10)));
		lines.push(truncateToWidth(headerLine, width));
		lines.push("");

		if (this.todos.length === 0) {
			lines.push(truncateToWidth(`  ${th.fg("dim", "No todos yet. Ask the agent to use todo_write.")}`, width));
		} else {
			const counts = countsOf(this.todos);
			lines.push(
				truncateToWidth(
					`  ${th.fg("muted", `${counts.completed}/${this.todos.length} completed · ${counts.inProgress} in progress`)}`,
					width,
				),
			);
			lines.push("");
			for (const todo of this.todos) {
				const mark =
					todo.status === "completed"
						? th.fg("success", "✓")
						: todo.status === "in_progress"
							? th.fg("accent", "◐")
							: th.fg("dim", "○");
				const text =
					todo.status === "completed"
						? th.fg("dim", todo.content)
						: todo.status === "in_progress"
							? th.fg("text", todo.content)
							: th.fg("muted", todo.content);
				lines.push(truncateToWidth(`  ${mark} ${text}`, width));
			}
		}

		lines.push("");
		lines.push(truncateToWidth(`  ${th.fg("dim", "Press Escape to close")}`, width));
		lines.push("");
		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}
