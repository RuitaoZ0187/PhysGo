import { readClipboardImage, readClipboardText } from "@earendil-works/pi-coding-agent";
import type { Editor, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { PromptImage } from "@physgo/contracts";
import { appKeyLabel, matchesAppAction } from "@physgo/ui";
import { readStoredImage, storeImage } from "../session-image.ts";
import type { DraftImageKeys, SessionUiBranchState } from "../session-ui-state.ts";
import { showImage } from "./research.ts";

/** Match Pi's secondary-button paste rules. VS Code and Tabby also send a native paste. */
export function isEditorPaste(event: TuiMouseEvent): boolean {
	return (
		event.type === "press" &&
		event.button === "right" &&
		!event.ctrl &&
		!event.alt &&
		!event.shift &&
		!/^(vscode|tabby)$/i.test(process.env.TERM_PROGRAM ?? "")
	);
}

export interface ImageSubmission {
	alias?: string;
	images: PromptImage[];
	restore(): void;
	restoreMarkers(): void;
}

const marker = /\[图 ([1-9]\d*)\]/g;
export type ImageClipboard = () => Promise<{ bytes: Uint8Array; mimeType: string } | null>;

/** Marker numbers belong to an editor. A path or marker pasted as text cannot open a local file. */
export function createImageDrafts(
	agentDir: string,
	notify: (message: string, level?: "warning" | "error") => void,
	active: (target: string) => boolean,
	vision: (target: string) => boolean,
	readImage: ImageClipboard = readClipboardImage,
) {
	const targets = new Map<string, Map<string, string>>();
	const reading = new Map<string, ReturnType<Editor["reservePaste"]>>();
	let pasteSerial = 0;
	let generation = 0;
	let next = 0;
	function restore(state?: SessionUiBranchState) {
		generation++;
		const pending = [...reading.values()];
		reading.clear();
		for (const slot of pending) slot.finish();
		targets.clear();
		next = 0;
		for (const [target, keys] of Object.entries(state?.imageDrafts ?? {})) {
			targets.set(target, new Map(Object.entries(keys)));
			for (const id of Object.keys(keys)) next = Math.max(next, Number(id));
		}
	}
	function references(target: string, text: string) {
		const keys = targets.get(target);
		const refs = new Map<string, string>();
		if (keys) {
			for (const match of text.matchAll(marker)) {
				const id = match[1]!;
				const key = keys.get(id);
				if (key) refs.set(id, key);
			}
		}
		return refs;
	}
	function snapshot(target: string, text: string): DraftImageKeys | undefined {
		const refs = references(target, text);
		return refs.size ? Object.fromEntries(refs) : undefined;
	}

	function cancelChanged() {
		for (const [target, pending] of reading) {
			const focused = active(target);
			if (focused && pending.present()) continue;
			reading.delete(target);
			pending.finish();
			notify(focused ? "占位已删除，已取消粘贴。" : "输入焦点已切换，未粘贴。请在目标输入框重试。", "warning");
		}
	}

	async function paste(target: string, editor: Editor, tui: TUI, imageOnly = false) {
		if (!active(target)) {
			notify("当前输入框不可编辑，未读取剪贴板。", "warning");
			return;
		}
		const owner = generation;
		cancelChanged();
		if (reading.has(target)) {
			notify("Clipboard busy", "warning");
			return;
		}
		let placeholder: string;
		do {
			placeholder = `[Pasting… ${++pasteSerial}]`;
		} while (editor.getText().includes(placeholder));
		const pending = editor.reservePaste(placeholder);
		reading.set(target, pending);
		tui.requestRender();
		const focusHost = tui as TUI & { getFocusedComponent?(): unknown };
		const focus = focusHost.getFocusedComponent?.();
		const current = () => {
			if (owner !== generation || reading.get(target) !== pending) return false;
			if (!pending.present()) {
				notify("占位已删除，已取消粘贴。", "warning");
				return false;
			}
			if (active(target) && focus === focusHost.getFocusedComponent?.()) return true;
			notify("输入焦点已切换，未粘贴。请在目标输入框重试。", "warning");
			return false;
		};
		try {
			let readError: unknown;
			const image = await readImage().catch((error) => {
				readError = error;
				return null;
			});
			if (!current()) return;
			if (image) {
				const key = storeImage(agentDir, {
					type: "image",
					mimeType: image.mimeType,
					data: Buffer.from(image.bytes).toString("base64"),
				});
				const keys = targets.get(target) ?? new Map<string, string>();
				while (editor.getText().includes(`[图 ${next + 1}]`)) next++;
				const id = String(++next);
				keys.set(id, key);
				targets.set(target, keys);
				reading.delete(target);
				pending.finish(`[图 ${id}]`);
				const preview = appKeyLabel("app.clipboard.previewImage", "f6").toUpperCase();
				const remove = appKeyLabel("tui.editor.deleteCharBackward", "backspace").split("/")[0];
				notify(
					`[图 ${id}] · Local draft · ${vision(target) ? "Vision" : "Text only"}${preview ? ` · ${preview} Preview` : ""}${remove ? ` · ${remove[0]!.toUpperCase() + remove.slice(1)} Remove` : ""}`,
				);
			} else {
				// Explicit /paste-image must never insert an unrelated clipboard string.
				const text = imageOnly ? null : await readClipboardText();
				if (!current()) return;
				if (text) {
					reading.delete(target);
					pending.finish(text.replaceAll("\x1b", ""), true);
				} else if (readError) throw readError;
				else notify("剪贴板中未读取到图片，请重新截图后用 /paste-image 重试。", "warning");
			}
			tui.requestRender();
		} catch (error) {
			if (current()) notify(`粘贴失败。${error instanceof Error ? error.message : String(error)}`, "warning");
		} finally {
			if (reading.get(target) === pending) {
				reading.delete(target);
				pending.finish();
			}
		}
	}
	function input(target: string, editor: Editor, tui: TUI, data: string) {
		if (
			reading.has(target) &&
			(matchesAppAction(data, "tui.input.submit", "enter") ||
				matchesAppAction(data, "app.message.followUp", "alt+enter"))
		)
			return waiting(target);
		if (matchesAppAction(data, "app.clipboard.pasteImage", "ctrl+v")) {
			void paste(target, editor, tui);
			return true;
		}
		if (!matchesAppAction(data, "app.clipboard.previewImage", "f6")) return false;
		const refs = references(target, editor.getText());
		if (!refs.size) return false;
		const { line, col } = editor.getCursor();
		const atCursor = Array.from((editor.getLines()[line] ?? "").matchAll(marker)).find(
			(m) => m.index <= col && m.index + m[0].length >= col && refs.has(m[1]!),
		);
		const key = (atCursor ? refs.get(atCursor[1]!) : [...refs.values()].at(-1))!;
		try {
			const gallery = Array.from(refs.values(), (item) => readStoredImage(agentDir, item));
			showImage(tui, gallery[[...refs.values()].indexOf(key)]!, undefined, gallery);
		} catch (error) {
			notify(String(error), "warning");
		}
		return true;
	}
	function waiting(target: string) {
		if (!reading.has(target)) return false;
		notify("正在读取剪贴板，请核对草稿后再发送。", "warning");
		return true;
	}
	function prepare(target: string, text: string, restoreText: () => void): ImageSubmission | undefined | false {
		if (waiting(target)) {
			restoreText();
			return false;
		}
		const refs = references(target, text);
		const owner = generation;
		if (!refs.size) {
			if (!text.startsWith("/")) targets.delete(target);
			return undefined;
		}
		try {
			const images = Array.from(refs.values(), (key) => readStoredImage(agentDir, key));
			// Pending images travel with their submission. A later text paste, including recalled history,
			// cannot accidentally attach images from that submission.
			targets.delete(target);
			function restoreMarkers() {
				if (owner !== generation) return;
				const keys = targets.get(target) ?? new Map<string, string>();
				for (const [id, key] of refs) keys.set(id, key);
				targets.set(target, keys);
			}
			return {
				alias: target === "main" ? undefined : target,
				images,
				restoreMarkers,
				restore() {
					if (owner !== generation) return;
					restoreMarkers();
					restoreText();
				},
			};
		} catch (error) {
			notify(String(error), "warning");
			restoreText();
			return false;
		}
	}
	return {
		marker: /\[图 [1-9]\d*\]|\[Pasting… \d+\]/g,
		restore,
		snapshot,
		prepare,
		input,
		paste,
		cancelChanged,
		waiting,
	};
}
export type ImageDrafts = ReturnType<typeof createImageDrafts>;
