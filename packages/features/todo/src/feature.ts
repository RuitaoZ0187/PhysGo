// Todo feature: a session-branch-backed todo list with one whole-list tool.

import type { Feature, FeatureContext, SessionPort, TodoItem } from "@physgo/contracts";
import { reconstructTodoSnapshot, type TodoSnapshot } from "./model.ts";
import { createTodoWriteTool } from "./tool.ts";
import { buildTodoView } from "./view.ts";

export const TODO_FEATURE_ID = "todo";
export const TODO_COMMAND_NAME = "todos";

export function readTodoSnapshot(session: Pick<SessionPort, "getBranch">): TodoSnapshot {
	return reconstructTodoSnapshot(session.getBranch());
}

export function readTodos(session: Pick<SessionPort, "getBranch">): TodoItem[] {
	return readTodoSnapshot(session).todos;
}

export function createTodoFeature(): Feature {
	return {
		id: TODO_FEATURE_ID,
		register(context: FeatureContext): void {
			context.tools.register(
				createTodoWriteTool({
					readCurrent: () => reconstructTodoSnapshot(context.session.getBranch()),
				}),
			);
			context.commands.register({
				name: TODO_COMMAND_NAME,
				description: "Show current todo list",
				handler(_args, commandContext) {
					const view = buildTodoView(readTodos(commandContext.session));
					commandContext.notify(view.visible ? `${view.heading}\n${view.plainText}` : view.plainText, "info");
				},
			});
		},
	};
}
