import { readClipboardText, scopedTheme, slotFg, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Editor, matchesKey, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import type { ActivityLine, AgentsPanel } from "@physgo/subagents";
import { appKeyLabel, matchesAppAction, renderEditorFrame } from "@physgo/ui";
import type { ImageDrafts, ImageSubmission } from "./image-drafts.ts";
/** A separate Pi editor per thread keeps drafts, paste buffers and history out of the main prompt. */
export function createDiscussionComposer(
	tui: TUI,
	theme: Theme,
	active: () => string | undefined,
	send: (text: string, pictures?: ImageSubmission, delivery?: "follow-up") => void,
	readText = readClipboardText,
	history?: (alias: string) => readonly ActivityLine[],
	onDraftChange?: (alias: string, text: string) => void,
	isRunning?: (alias: string) => boolean,
	spinner?: () => string,
	pictures?: ImageDrafts,
	queued?: AgentsPanel["queuedChat"],
) {
	const editors = new Map<string, Editor>();
	const renderInput = () => {
		// Input echo must not wait for the 16ms frame throttle (05-05). Use
		// the immediate scheduler when available; lightweight test doubles keep
		// their requestRender fallback.
		const immediate = (tui as TUI & { requestImmediateRender?(): void }).requestImmediateRender;
		if (typeof immediate === "function") immediate.call(tui);
		else tui.requestRender();
	};
	// Same navigation as pi-clean Discuss. Read the already projected thread only
	// on entry to history, never a child file, a fork pack or a different session.
	let browse: { editor: Editor; list: string[]; index: number; draft: string } | undefined;
	function historyInput(alias: string, editor: Editor, data: string) {
		if (!history) return false;
		const up =
			matchesAppAction(data, "tui.editor.cursorUp", "up") || matchesAppAction(data, "tui.editor.historyPrevious");
		const down =
			matchesAppAction(data, "tui.editor.cursorDown", "down") || matchesAppAction(data, "tui.editor.historyNext");
		if ((!up && !down) || browse?.editor !== editor) browse = undefined;
		if (!up && !down) return false;
		if (!browse) {
			const cursor = editor.getCursor();
			if (!up || cursor.line > 0 || cursor.col > 0) return false;
			const sent = new Set<string>();
			for (const row of history(alias)) {
				if (row.speaker !== "user" || !row.text.startsWith("You · ")) continue;
				const body = row.text.slice("You · ".length).trim();
				if (!body || body.startsWith("[Discuss thread context]") || body.startsWith("[PhysGo subagent task]"))
					continue;
				sent.delete(body);
				sent.add(body);
			}
			if (!sent.size) return false;
			const list = [...sent].slice(-100);
			browse = { editor, list, index: list.length, draft: editor.getExpandedText() };
		}
		browse.index = Math.max(0, browse.index + (up ? -1 : 1));
		if (browse.index === browse.list.length) {
			const draft = browse.draft;
			browse = undefined;
			editor.setText(draft);
		} else editor.setText(browse.list[browse.index]!);
		return true;
	}
	const baseTheme = theme;
	theme = scopedTheme(theme, "discuss.composer");
	let visible: { alias: string; top: number; start: number; width: number; height: number } | undefined;
	const tint = (s: string) => theme.fg("accent", s);
	const dim = (s: string) => theme.fg("dim", s);
	function submit(alias: string, editor: Editor, text: string, delivery?: "follow-up") {
		if (active() !== alias || !text.trim()) return;
		if (alias.startsWith("discuss-") && text === "/paste-image" && pictures) {
			void pictures.paste(alias, editor, tui, true);
			return;
		}
		if (!history) editor.addToHistory(text);
		const images = pictures?.prepare(alias, text, () => {
			if (editors.get(alias) !== editor) return;
			editor.setText([text, editor.getExpandedText()].filter(Boolean).join("\n\n"));
			renderInput();
		});
		if (images !== false) send(text, images, delivery);
	}
	function get(alias: string) {
		const prior = editors.get(alias);
		if (prior) return prior;
		const editor = new Editor(
			tui,
			{
				borderColor: tint,
				textColor: (s) => theme.fg("text", s),
				selectList: { selectedPrefix: tint, selectedText: tint, description: dim, scrollInfo: dim, noMatch: dim },
			},
			{ paddingX: 0 },
		);
		if (alias.startsWith("discuss-")) editor.atomicMarkers = pictures?.marker;
		editor.onSubmit = (text) => submit(alias, editor, text);
		editor.onChange = () => {
			pictures?.cancelChanged();
			renderInput();
			onDraftChange?.(alias, editor.getExpandedText());
		};
		editors.set(alias, editor);
		return editor;
	}
	return {
		prepend(alias: string, text: string) {
			const editor = get(alias);
			browse = undefined;
			editor.setText([text, editor.getExpandedText()].filter(Boolean).join("\n\n"));
			renderInput();
		},
		restore(alias: string, text: string) {
			const editor = editors.get(alias);
			if (editor && !editor.getText()) editor.setText(text);
		},
		texts() {
			const result: Record<string, string> = {};
			for (const [alias, editor] of editors) {
				const text = editor.getExpandedText();
				if (text) result[alias] = text;
			}
			return result;
		},
		restoreAll(drafts: Readonly<Record<string, string>>) {
			for (const [alias, text] of Object.entries(drafts)) {
				if (typeof text !== "string" || text.length === 0) continue;
				const editor = get(alias);
				if (!editor.getText()) editor.setText(text);
			}
		},
		empty() {
			const alias = active();
			return !alias || !editors.get(alias)?.getText();
		},
		reset() {
			browse = undefined;
			visible = undefined;
			editors.clear();
		},
		prune(threads: readonly string[]) {
			for (const alias of editors.keys())
				if (!threads.includes(alias)) {
					if (browse?.editor === editors.get(alias)) browse = undefined;
					editors.delete(alias);
				}
		},
		queue() {
			const alias = active();
			// A queue key in an idle Chat must neither send its draft nor fall through to the main editor.
			if (!alias || !isRunning?.(alias) || pictures?.waiting(alias)) return;
			const editor = get(alias);
			const text = editor.getExpandedText().trim();
			if (!text) return;
			browse = undefined;
			editor.setText("");
			submit(alias, editor, text, "follow-up");
		},
		input(data: string) {
			const alias = active();
			if (!alias || matchesKey(data, "escape") || matchesKey(data, "ctrl+q") || data.startsWith("\x1b[<"))
				return false;
			const editor = get(alias);
			if (historyInput(alias, editor, data)) {
				renderInput();
				return true;
			}
			if (alias.startsWith("discuss-") && pictures?.input(alias, editor, tui, data)) return true;
			if (matchesAppAction(data, "app.clipboard.pasteImage", "ctrl+v")) {
				// A text-only reply editor must not attach files or paste into a replacement thread.
				const focusHost = tui as TUI & { getFocusedComponent?(): unknown };
				const focus = focusHost.getFocusedComponent?.();
				void readText()
					.then((text) => {
						if (
							!text ||
							editors.get(alias) !== editor ||
							active() !== alias ||
							focusHost.getFocusedComponent?.() !== focus
						)
							return;
						editor.handleInput(`\x1b[200~${text.replaceAll("\x1b", "")}\x1b[201~`);
						renderInput();
					})
					.catch(() => {
						/* Follow Pi's best-effort text paste behavior. */
					});
				return true;
			}
			if (matchesKey(data, "ctrl+c")) {
				if (!editor.getText()) return true;
				editor.setText("");
			} else editor.handleInput(data);
			renderInput();
			return true;
		},
		click(alias: string, row: number, x: number, paste = false) {
			if (!visible || visible.alias !== alias || row < visible.top) return;
			row -= visible.top;
			browse = undefined;
			if (paste) {
				if (alias === active() && alias.startsWith("discuss-")) void pictures?.paste(alias, get(alias), tui);
				return;
			}
			const { width, height, start } = visible;
			get(alias).handleMouse({
				type: "click",
				button: "left",
				width,
				height,
				x: Math.max(0, x - 2),
				y: row + start,
				screenX: x,
				screenY: row,
				shift: false,
				alt: false,
				ctrl: false,
			});
		},
		render(width: number, height: number, thread?: string, focused = true) {
			visible = undefined;
			const alias = thread ?? active();
			if (!alias || width < 5 || height < 1) return [];
			const editor = get(alias);
			// Agent details have no dedicated Discuss header and still need a reply target.
			const heading = !thread && height >= 4 ? [tint(`Reply to ${alias}`)] : [];
			height -= heading.length;
			editor.focused = focused && active() === alias;

			const inner = Math.max(1, width - 4);
			const raw = editor.render(inner);
			const frame = renderEditorFrame(raw, width, {
				focused: editor.focused,
				theme: { fg: (color, text) => theme.fg(color === "accent" ? "accent" : "border", text) },
			});
			if (width >= 6) {
				const running = isRunning?.(alias);
				const icon = running ? (spinner?.() ?? "●") : "";
				const target = ` ${alias.startsWith("discuss-") ? "Chat" : "Agent"} #${alias.split("-").at(-1)} `;
				const status = !running ? "" : width >= target.length + 15 ? `${icon} Working ` : icon;
				const label = width >= target.length + status.length + 3 ? target : "";
				const paint = editor.focused ? tint : dim;
				frame[0] =
					paint(`╭─${label}`) +
					(status ? slotFg(baseTheme, "input.status.working", status) : "") +
					paint(`${"─".repeat(width - label.length - status.length - 3)}╮`);
			}
			const pending = queued?.(alias);
			const queue: string[] = [];
			if (pending && height >= 2) {
				const key = appKeyLabel("app.message.dequeue", "alt+up").split("/")[0];
				const hint = " ↳ " + key + " to edit all queued messages";
				const compact = height < 5 && width >= 40 ? "  ↳ " + key + " Edit" : "";
				const items = [pending.text, ...pending.remaining].slice(0, Math.max(1, height - 4));
				for (const [i, message] of items.entries()) {
					const label = i < pending.steeringCount ? "Steering" : "Follow-up";
					const count =
						i === items.length - 1 && pending.count > items.length ? " +" + (pending.count - items.length) : "";
					const text = message.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ");
					queue.push(
						dim(
							truncateToWidth(
								" " + label + ": " + text,
								Math.max(1, width - visibleWidth(count + compact)),
								"…",
							) +
								count +
								compact,
						),
					);
				}
				if (height >= 5)
					queue.push(
						dim(truncateToWidth(visibleWidth(hint) <= width ? hint : " ↳ " + key + " Edit queue", width)),
					);
				height -= queue.length;
			}
			const body = frame.slice(1, -1);
			const limit = Math.min(6, Math.max(1, height - 2));
			const cursor = body.findIndex((line) => line.includes(CURSOR_MARKER));
			const start = Math.max(
				0,
				Math.min(body.length - limit, (cursor < 0 ? body.length - 1 : cursor) - Math.floor(limit / 2)),
			);
			visible = {
				alias,
				top: heading.length + queue.length,
				width: inner,
				height: raw.length,
				start: start + (height === 1 ? 1 : 0),
			};
			if (!body.length) return frame.slice(0, height);
			return [
				...heading,
				...queue,
				...(height > 1 ? [frame[0]] : []),
				...body.slice(start, start + limit),
				...(height > 2 ? [frame[frame.length - 1]] : []),
			];
		},
	};
}

// The discussion shares the main input listener but owns its scroll position.
// Offsets count from the newest line so replies remain pinned until the user scrolls up.
export function createDiscussionViewport() {
	let owner: unknown;
	let layer = "";
	let fromBottom = 0;
	let page = 1;
	let maximum = 0;
	let start = 0;
	let keepStart = false;
	function scroll(delta: number) {
		fromBottom = Math.max(0, Math.min(maximum, fromBottom - delta));
	}
	return {
		scroll,
		start: () => start,
		keepStartOnFold() {
			keepStart = true;
		},
		seek: (row: number) => {
			fromBottom = Math.max(0, Math.min(maximum, maximum - row));
		},
		older: () => fromBottom > 0,
		input(data: string, context: boolean) {
			if (matchesKey(data, "pageUp")) scroll(-page);
			else if (matchesKey(data, "pageDown")) scroll(page);
			else if (matchesAppAction(data, "tui.altScreen.top", "ctrl+home") || (context && matchesKey(data, "home")))
				scroll(-Infinity);
			else if (matchesAppAction(data, "tui.altScreen.bottom", "ctrl+end") || (context && matchesKey(data, "end")))
				scroll(Infinity);
			else if (context && (matchesKey(data, "up") || matchesKey(data, "k"))) scroll(-1);
			else if (context && (matchesKey(data, "down") || matchesKey(data, "j"))) scroll(1);
			else return false;
			return true;
		},
		render(host: unknown, alias: string, context: boolean, all: readonly { line: string }[], height: number) {
			const key = alias + (context ? "-context" : "");
			const room = Math.max(0, height);
			page = Math.max(1, Math.floor(room / 2));
			maximum = Math.max(0, all.length - room);
			if (host !== owner || layer !== key) {
				owner = host;
				layer = key;
				fromBottom = context ? maximum : 0;
			} else if (keepStart && !context) {
				// Ctrl+O can add hundreds of rows above the reply. Start at the expanded first page.
				fromBottom = maximum - start;
			}
			keepStart = false;
			scroll(0);
			const end = all.length - fromBottom;
			start = Math.max(0, end - room);
			return all.slice(start, end);
		},
	};
}
