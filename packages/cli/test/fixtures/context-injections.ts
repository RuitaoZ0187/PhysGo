import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { type ShowContextInjections, showContextInjections } from "../../src/interactive/context-injections.ts";

export function injectionOverlay(...[snapshot, request]: Parameters<ShowContextInjections>) {
	const terminal = { columns: 100, rows: 40 };
	const theme = {
		fg: (_: string, s: string) => s,
		bg: (_: string, s: string) => s,
		bold: (s: string) => s,
		inverse: (s: string) => s,
		underline: (s: string) => s,
		getColorMode: () => "truecolor",
	} as unknown as Theme;
	let component!: Component;
	let closed = 0;
	const tui = {
		terminal,
		requestRender() {},
		showOverlay(c: Component) {
			component = c;
			return {
				hide() {
					closed++;
				},
			};
		},
	} as unknown as TUI;
	const abort = new AbortController();
	const copied: string[] = [];
	const done = showContextInjections(snapshot, request, tui, theme, abort.signal, async (text) => {
		copied.push(text);
	});
	const render = () => component.render(terminal.columns);
	const frame = () => stripVTControlCharacters(render().join("\n"));
	return {
		terminal,
		render,
		frame,
		done,
		copied,
		abort,
		closed: () => closed,
		key: (key: string) => component.handleInput?.(key),
		mouse: (event: Partial<TuiMouseEvent>) => component.handleMouse?.(event as TuiMouseEvent),
	};
}
