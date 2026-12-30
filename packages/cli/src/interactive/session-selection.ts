import {
	type AgentSession,
	copyToClipboard,
	type SessionInfo,
	SessionSelectorComponent,
	TreeSelectorComponent,
	UserMessageSelectorComponent,
} from "@earendil-works/pi-coding-agent";
import { type Component, getKeybindings, isKeyRelease, isKeyRepeat, type TUI } from "@earendil-works/pi-tui";
import { redactRuntimeErrorText } from "@physgo/runtime";
import { loadWorkspaceSessionPreviews, renameWorkspaceSession, treeLabelWriter } from "../session-browser.ts";

type Mount = (component: Component) => () => void;

function choose(
	tui: TUI,
	mount: Mount,
	signal: AbortSignal,
	create: (select: (id: string) => void, cancel: () => void) => Component & { dispose?(): void },
): Promise<string | undefined> {
	if (signal.aborted) return Promise.resolve(undefined);
	return new Promise((resolve) => {
		function finish(id?: string) {
			signal.removeEventListener("abort", cancel);
			removeKeys();
			component.dispose?.();
			unmount();
			resolve(signal.aborted ? undefined : id);
		}
		function cancel() {
			finish();
		}
		const component = create(finish, cancel);
		const removeKeys = tui.addInputListener((data) => {
			if (isKeyRelease(data)) return { consume: true };
			const navigation = ["tui.select.up", "tui.select.down", "tui.select.pageUp", "tui.select.pageDown"] as const;
			if (isKeyRepeat(data) && !navigation.some((action) => getKeybindings().matches(data, action)))
				return { consume: true };
		});
		const unmount = mount(component);
		signal.addEventListener("abort", cancel, { once: true });
	});
}

function previewText(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}]+/gu, " ");
}

export function selectTreeEntry(
	session: AgentSession,
	tui: TUI,
	mount: Mount,
	signal: AbortSignal,
	actions: { copyText?: (text: string) => Promise<void>; notify(text: string, level?: "info" | "error"): void },
	initialSelectedId?: string,
) {
	const tree = session.sessionManager.getTree();
	if (!tree.length) return Promise.resolve(undefined);
	const pending = [...tree];
	while (pending.length > 0) {
		const node = pending.pop()!;
		// The native chooser formats previews directly. Keep its input separate from the stored transcript.
		if (node.label !== undefined) node.label = previewText(node.label);
		node.entry = JSON.parse(
			JSON.stringify(node.entry, (key, value: unknown) => {
				if (key === "data") return undefined; // No image or binary data is rendered in this chooser.
				if (typeof value !== "string") return value;
				// TreeList normalizes these fields for display but copies the original line breaks.
				if (key === "text" || key === "content" || key === "summary" || key === "command")
					return value.replace(/\r\n|(?![\n\t\u200c\u200d])[\p{Cc}\p{Cf}]/gu, (c) => (c === "\r\n" ? c : " "));
				return previewText(key === "errorMessage" ? redactRuntimeErrorText(value) : value);
			}),
		) as typeof node.entry;
		for (const child of node.children) pending.push(child);
	}
	const writeLabel = treeLabelWriter(session.sessionManager);
	return choose(tui, mount, signal, (select, cancel) => {
		let active = true;
		const selector = new TreeSelectorComponent(
			tree,
			session.sessionManager.getLeafId(),
			tui.terminal.rows,
			select,
			cancel,
			(id, label) => {
				if (!active || signal.aborted) return false;
				try {
					if (writeLabel(id, label)) return true;
				} catch {
					/* A failed append must not appear as a saved label. */
				}
				actions.notify("Could not save tree label. Check the current session and label.", "error");
				return false;
			},
			initialSelectedId,
			session.settingsManager.getTreeFilterMode(),
		);
		selector.onCopy = async (text) => {
			if (!active || signal.aborted) return;
			if (!text) return actions.notify("Selected entry has no text to copy", "error");
			try {
				await (actions.copyText ?? copyToClipboard)(text);
				if (active && !signal.aborted) actions.notify("Copied selected message to clipboard");
			} catch {
				if (active && !signal.aborted) actions.notify("Clipboard unavailable.", "error");
			}
		};
		return Object.assign(selector, {
			dispose() {
				active = false;
			},
		});
	});
}

export function selectForkEntry(session: AgentSession, tui: TUI, mount: Mount, signal: AbortSignal) {
	const messages = session.getUserMessagesForForking().map(({ entryId, text }) => ({
		id: entryId,
		text: previewText(redactRuntimeErrorText(text)),
	}));
	if (!messages.length) return Promise.resolve(undefined);
	return choose(tui, mount, signal, (select, cancel) => {
		const selector = new UserMessageSelectorComponent(messages, select, cancel);
		return {
			capturesViewportInput: true,
			render: (width) => selector.render(width),
			handleMouse: (event) => selector.handleMouse(event),
			invalidate: () => selector.invalidate(),
			handleInput: (data) => selector.getMessageList().handleInput(data),
		};
	});
}

/** Keep Pi list navigation and previews within the current authorized workspace. */
export function selectResumeSession(
	session: AgentSession,
	agentDir: string,
	tui: TUI,
	mount: Mount,
	signal: AbortSignal,
	onSessionMutated?: (sessionId: string, sessionFile: string) => void,
): Promise<string | undefined> {
	return choose(tui, mount, signal, (select, cancel) => {
		const rows = new Map<string, string>();
		const remember = (sessions: SessionInfo[]) => {
			// Pi does not persist a fresh header-only session until a conversation starts.
			// The managed host persists one eagerly. Exclude only its current blank placeholder.
			const current = session.sessionManager.getSessionFile();
			sessions = sessions.filter(
				(row) => row.path !== current || row.messageCount || row.messageCountIsMinimum || row.name,
			);
			rows.clear();
			for (const row of sessions) rows.set(row.path, row.id);
			return sessions;
		};
		return new SessionSelectorComponent(
			async (onProgress, loadSignal) => {
				const sessions = await loadWorkspaceSessionPreviews(
					{ cwd: session.sessionManager.getCwd(), agentDir, displayTitles: true },
					(loaded, total, items) => onProgress?.(loaded, total, remember(items)),
					loadSignal,
				);
				return remember(sessions);
			},
			async () => [],
			(path) => {
				const id = rows.get(path);
				if (id) select(id);
			},
			cancel,
			cancel,
			() => tui.requestRender(),
			{
				workspaceOnly: true,
				// The managed dock shares its height with the transcript and footer.
				terminalRows: () => Math.max(1, tui.terminal.rows - 3),
				renameSession: async (path, name) => {
					const id = rows.get(path);
					if (!id || !name || signal.aborted) throw new Error("Invalid session selection");
					renameWorkspaceSession(session.sessionManager, path, id, name, {
						lockHeld: path === session.sessionManager.getSessionFile(),
					});
					onSessionMutated?.(id, path);
				},
			},
			session.sessionManager.getSessionFile(),
		);
	});
}
