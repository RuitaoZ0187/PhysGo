import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, isKeyRelease, matchesKey, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { TodoItem } from "@physgo/contracts";
import { TodoListComponent } from "@physgo/ui";

import { createScrollRail } from "./scroll-rail.ts";

export function showTodos(
	todos: readonly TodoItem[],
	tui: TUI,
	theme: Theme,
	mount: (component: Component) => () => void,
	signal: AbortSignal,
): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const rail = createScrollRail();
		let closed = false;
		let unmount: () => void;
		function close() {
			if (closed) return;
			closed = true;
			signal.removeEventListener("abort", close);
			unmount();
			resolve();
		}
		const safeTodos = todos.map((todo) => ({ ...todo, content: todo.content.replace(/[\p{Cc}\p{Cf}]+/gu, " ") }));
		const list = new TodoListComponent(safeTodos, theme, close);
		let offset = 0;
		let pageSize = 1;
		let maximum = 0;
		const component = {
			...rail.selection,
			capturesViewportInput: true,
			invalidate: () => list.invalidate(),
			render(width: number) {
				const lines = list.render(width);
				// Keep the close hint visible when the checklist fills the dialog.
				const footer = lines.slice(-3);
				const body = lines.slice(0, -3);
				pageSize = Math.max(1, tui.terminal.rows - footer.length - 8);
				maximum = Math.max(0, body.length - pageSize);
				offset = Math.min(offset, maximum);
				return rail.paint([...body.slice(offset, offset + pageSize), ...footer], {
					width,
					top: 0,
					height: Math.min(pageSize, body.length),
					total: body.length,
					offset,
					theme,
				});
			},
			handleMouse(event: TuiMouseEvent) {
				if (closed) return;
				if (event.type === "wheel" && event.wheelDelta) {
					offset = Math.max(0, Math.min(maximum, offset + event.wheelDelta));
					return { handled: true, render: true };
				}
				return rail.mouse(event, (next) => {
					offset = next;
				});
			},
			handleInput(data: string) {
				if (closed || isKeyRelease(data)) return;
				if (matchesKey(data, "up")) offset--;
				else if (matchesKey(data, "down")) offset++;
				else if (matchesKey(data, "pageUp")) offset -= pageSize;
				else if (matchesKey(data, "pageDown")) offset += pageSize;
				else if (matchesKey(data, "home")) offset = 0;
				else if (matchesKey(data, "end")) offset = maximum;
				else {
					list.handleInput(data);
					return;
				}
				offset = Math.min(maximum, Math.max(0, offset));
				tui.requestRender();
			},
		};
		unmount = mount(component);
		signal.addEventListener("abort", close, { once: true });
	});
}
