import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	getKeybindings,
	isKeyRelease,
	Markdown,
	matchesKey,
	Text,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";

import { createScrollRail } from "./scroll-rail.ts";
export function showReleaseNotes(
	release: string,
	tui: TUI,
	mount: (component: Component) => () => void,
	signal: AbortSignal,
): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const rail = createScrollRail();
		const markdown = new Markdown(release, 1, 0, getMarkdownTheme());
		const hint = new Text("↑↓ Scroll · Page Up / Down · Esc Close", 1, 0);
		const compactHint = new Text("↑↓ · Esc Close", 0, 0);
		let page = 1;
		let offset = 0;
		let maximum = 0;
		const component = {
			...rail.selection,
			capturesViewportInput: true,
			render(width: number) {
				const body = markdown.render(Math.max(1, width - 1));
				const footer = (width < 42 ? compactHint : hint).render(width).slice(0, 1);
				// Reserve the hint and both status rows even in the compact split layout.
				page = Math.max(1, tui.terminal.rows - 10 - footer.length);
				maximum = Math.max(0, body.length - page);
				offset = Math.min(offset, maximum);
				const visible = body.slice(offset, offset + page);
				return rail.paint([...visible, ...footer], {
					width,
					top: 0,
					height: visible.length,
					total: body.length,
					offset,
				});
			},
			invalidate: () => markdown.invalidate(),
			handleMouse(event: TuiMouseEvent) {
				if (event.type === "wheel" && event.wheelDelta) {
					offset = Math.max(0, Math.min(maximum, offset + event.wheelDelta));
					return { handled: true, render: true };
				}
				return rail.mouse(event, (next) => {
					offset = next;
				});
			},
			handleInput(data: string) {
				if (isKeyRelease(data)) return;
				const keys = getKeybindings();
				if (keys.matches(data, "tui.select.cancel")) return close();
				if (keys.matches(data, "tui.select.up")) offset--;
				else if (keys.matches(data, "tui.select.down")) offset++;
				else if (keys.matches(data, "tui.select.pageUp")) offset -= page;
				else if (keys.matches(data, "tui.select.pageDown")) offset += page;
				else if (matchesKey(data, "home")) offset = 0;
				else if (matchesKey(data, "end")) offset = maximum;
				else return;
				offset = Math.max(0, Math.min(offset, maximum));
				tui.requestRender();
			},
		};
		const unmount = mount(component);
		function close() {
			signal.removeEventListener("abort", close);
			unmount();
			resolve();
		}
		signal.addEventListener("abort", close, { once: true });
	});
}
