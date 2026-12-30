import { fileURLToPath } from "node:url";
import {
	getTerminalTheme,
	initTheme,
	KeybindingsManager,
	loadThemeFromPath,
	resolveThemeSetting,
	SessionSelectorComponent,
	setRegisteredThemes,
} from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	setKeybindings,
	type Terminal,
	TuiAltScreen,
} from "@earendil-works/pi-tui";
import { loadManagedSettings } from "../managed-settings.ts";
import { readAgentJson } from "../provider-config.ts";
import { loadWorkspaceSessionPreviews } from "../session-browser.ts";
import { createProductTerminal } from "./terminal.ts";

/** Pi startup picker, before any session or extensions are initialized. */
export async function selectStartupSession(
	cwd: string,
	agentDir: string,
	terminal: Terminal = createProductTerminal(),
): Promise<string | undefined> {
	const settings = await loadManagedSettings(agentDir);
	const bundled = loadThemeFromPath(fileURLToPath(new URL("./theme.json", import.meta.url)));
	setRegisteredThemes([bundled]);
	initTheme(resolveThemeSetting(settings.getThemeSetting(), getTerminalTheme()) ?? bundled.name);
	const keybindings = new KeybindingsManager();
	keybindings.setManagedBindings(
		(await readAgentJson(agentDir, "keybindings.json", true).catch(() => undefined)) ?? {},
	);
	const previous = getKeybindings();
	const ui = new TuiAltScreen(terminal, settings.getShowHardwareCursor(), agentDir);
	ui.setClearOnShrink(settings.getClearOnShrink());
	const rows = new Map<string, string>();
	const { promise, resolve } = Promise.withResolvers<string | undefined>();
	const cancel = () => resolve(undefined);
	setKeybindings(keybindings);
	let selector: SessionSelectorComponent | undefined;
	try {
		selector = new SessionSelectorComponent(
			async (progress, signal) => {
				// A later batch may contain a duplicate id. Publish rows only once the scan is complete.
				const items = await loadWorkspaceSessionPreviews(
					{ cwd, agentDir, displayTitles: true },
					(loaded, total) => progress?.(loaded, total),
					signal,
				);
				for (const item of items) rows.set(item.path, item.id);
				return items;
			},
			async () => [],
			(path) => resolve(rows.get(path)),
			cancel,
			cancel,
			() => ui.requestRender(),
			{ workspaceOnly: true, terminalRows: () => terminal.rows, showRenameHint: false, keybindings },
		);
		ui.setLayoutRoot(selector);
		ui.setFocus(selector);
		ui.addInputListener((data) => {
			if (isKeyRelease(data) || (isKeyRepeat(data) && keybindings.matches(data, "tui.select.confirm")))
				return { consume: true };
			if (matchesKey(data, "ctrl+c")) {
				cancel();
				return { consume: true };
			}
		});
		process.stdin.once("end", cancel);
		process.stdout.once("error", cancel);
		ui.start();
		const selection = await promise;
		if (process.stdin.isRaw) await terminal.drainInput();
		return selection;
	} finally {
		process.stdin.off("end", cancel);
		process.stdout.off("error", cancel);
		setKeybindings(previous);
		selector?.dispose();
		ui.stop({ preserveScreen: true });
	}
}
