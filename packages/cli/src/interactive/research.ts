// Interactive graphics is an optional display layer. Model input and history always keep their original bytes.
import { Worker } from "node:worker_threads";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	colorToHex,
	getCapabilities,
	getCellDimensions,
	getImageDimensions,
	Image,
	type InlineGraphic,
	type InlineSource,
	isViewportTUI,
	matchesKey,
	type OverlayHandle,
	ProcessTerminal,
	setCapabilities,
	setInlineRenderer,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

import { type PermissionService, readWorkspaceImage } from "@physgo/permission";

type Snapshot = { data: string; mimeType: string; original?: () => { data: string; mimeType: string } };
export interface RenderJob {
	id: number;
	input: InlineSource;
	protocol: "sixel" | "kitty" | "text";
	foreground: string;
	background: string;
	width: number;
	height: number;
	cell: { widthPx: number; heightPx: number };
}

const previews = new WeakMap<TUI, OverlayHandle>();
export function viewingImage(tui: TUI) {
	return previews.get(tui)?.isFocused() === true;
}
export function showImage(
	tui: TUI,
	image: Snapshot,
	onClose?: () => void,
	gallery: readonly Snapshot[] = [image],
): void {
	let index = Math.max(
		0,
		gallery.findIndex((item) => item.data === image.data),
	);
	let zoom = 0;
	let x = 0.5,
		y = 0.5;
	let compare = false;
	let cached: Image[] = [];
	let height = 0,
		columns = 0;
	const items = gallery.length ? gallery : [image];
	const overlay = tui.showOverlay(
		{
			capturesViewportInput: true,
			invalidate() {
				cached = [];
			},
			handleInput(key) {
				if (matchesKey(key, "escape") || matchesKey(key, "enter") || matchesKey(key, "ctrl+c")) {
					overlay.hide();
					previews.delete(tui);
					onClose?.();
					return;
				}
				if (matchesKey(key, "left")) index = (index + items.length - 1) % items.length;
				else if (matchesKey(key, "right")) index = (index + 1) % items.length;
				else if (key === "+" || key === "=") zoom = Math.min(8, zoom ? zoom * 2 : 1);
				else if (key === "-") zoom = zoom <= 1 ? 0 : zoom / 2;
				else if (key === "0" || key === "1") zoom = Number(key);
				else if (key === "c" && items.length > 1) compare = !compare;
				else if (zoom && /^[wasd]$/.test(key)) {
					x = Math.max(0, Math.min(1, x + (key === "a" ? -0.1 : key === "d" ? 0.1 : 0)));
					y = Math.max(0, Math.min(1, y + (key === "w" ? -0.1 : key === "s" ? 0.1 : 0)));
				} else return;
				cached = [];
				tui.requestRender();
			},
			render(width) {
				const available = Math.max(1, tui.terminal.rows - 6);
				if (height !== available || columns !== width) {
					cached = [];
					height = available;
					columns = width;
				}
				const count = compare && width >= 40 ? 2 : 1;
				const panel = Math.floor(width / count);
				const rows = Array.from({ length: count }, (_, offset) => {
					const i = (index + offset) % items.length;
					if (cached[offset]) return cached[offset].render(panel);
					const entry = items[i]!;
					const item = entry.original?.() ?? entry;
					const size = getImageDimensions(item.data, item.mimeType);
					const label =
						"Image " +
						(i + 1) +
						"/" +
						items.length +
						(size ? ` · ${size.widthPx}×${size.heightPx}` : "") +
						" · " +
						(zoom ? `${zoom}×` : "Fit");
					const frame = new Image(
						item.data,
						item.mimeType,
						{ fallbackColor: (text) => text },
						{ filename: label, zoom, pan: { x, y }, maxWidthCells: panel - 2, maxHeightCells: available },
					);
					cached[offset] = frame;
					return frame.render(panel);
				});
				const result = Array.from({ length: Math.max(...rows.map((item) => item.length)) }, (_, row) =>
					rows
						.map((item) => {
							const line = item[row] ?? "";
							return line + " ".repeat(Math.max(0, panel - visibleWidth(line)));
						})
						.join(""),
				);
				result.push(
					truncateToWidth(
						`Esc Close · +/− Zoom · 0 Fit · 1 Original · WASD Pan${items.length > 1 ? " · ←/→ Browse · c Compare" : ""}`,
						width,
					),
				);
				return result;
			},
		},
		{ width: "94%", maxHeight: "96%" },
	);
	previews.set(tui, overlay);
}

/** Pane layouts live outside the TUI component tree. Invalidate them on source and protocol changes. */
export let mediaRevision = 0;

/** Register against the product's single alternate-screen renderer. Heavy libraries stay in a lazy worker. */
export function mountResearch(
	tui: TUI,
	theme: Theme,
	images: () => readonly Snapshot[],
	permission?: PermissionService,
) {
	if (!isViewportTUI(tui)) return;
	let worker: Worker | undefined;
	let source = false;
	let sequence = 0;
	let offline = false;
	const pending = new Map<number, (graphic?: InlineGraphic) => void>();
	const forced = process.env.PHYS_GO_GRAPHICS;
	const before = getCapabilities();
	if (forced === "kitty") setCapabilities({ ...before, images: "kitty" });
	const multiplexed = !!(process.env.TMUX || process.env.STY || /^(?:screen|tmux)/.test(process.env.TERM ?? ""));
	let sixel = false;
	function protocol(): RenderJob["protocol"] {
		if (forced === "off") return "text";
		if (forced === "kitty" || forced === "sixel") return forced;
		if (multiplexed) return "text";
		if (getCapabilities().images === "kitty") return "kitty";
		return sixel ? "sixel" : "text";
	}
	function refresh() {
		mediaRevision++;
		tui.invalidate();
		tui.requestRender();
	}
	const terminal = tui.terminal;
	if (terminal instanceof ProcessTerminal) {
		terminal.onSixelCapability = () => {
			sixel = true;
			if (protocol() === "sixel") {
				terminal.write("\x1b[16t");
				refresh();
			}
		};
	}
	const colors = () => ({
		foreground: colorToHex(theme.colors.text),
		background: theme.appearance === "light" ? "#ffffff" : "#111318",
	});
	function failed() {
		offline = true;
		for (const resolve of pending.values()) resolve();
		pending.clear();
	}
	function draw(input: InlineSource, width: number, height: number): Promise<InlineGraphic | undefined> {
		if (offline || (protocol() === "text" && input.kind === "formula")) return Promise.resolve(undefined);
		try {
			if (!worker) {
				worker = new Worker(new URL("./research-worker.ts", import.meta.url), {
					resourceLimits: { maxOldGenerationSizeMb: 256 },
				});
				worker.on("message", ({ id, graphic }: { id: number; graphic?: InlineGraphic }) => {
					pending.get(id)?.(graphic);
					pending.delete(id);
				});
				worker.on("error", failed);
				worker.on("exit", failed);
				worker.unref();
			}
			const job: RenderJob = {
				input,
				protocol: protocol(),
				cell: getCellDimensions(),
				id: ++sequence,
				width,
				height,
				...colors(),
			};
			const result = new Promise<InlineGraphic | undefined>((resolve) => pending.set(job.id, resolve));
			worker.postMessage(job);
			return result;
		} catch {
			failed();
			return Promise.resolve(undefined);
		}
	}
	function view(image?: Snapshot) {
		const list = images();
		const current = image ?? list.at(-1);
		if (current && !tui.hasOverlay())
			showImage(tui, current, undefined, list.some((item) => item.data === current.data) ? list : [current]);
		return !!current;
	}
	setInlineRenderer({
		draw,
		open: view,
		loadImage: permission ? (href) => readWorkspaceImage(permission, href) : undefined,
		refresh: () => tui.requestRender(),
		key() {
			const cell = getCellDimensions();
			const { foreground, background } = colors();
			return [protocol(), cell.widthPx, cell.heightPx, foreground, background].join(":");
		},
		sourceMode: () => source,
		mathGraphics: () => protocol() !== "text",
	});
	return {
		view,
		toggle() {
			source = !source;
			refresh();
			return source;
		},
		dispose() {
			setInlineRenderer(undefined);
			if (forced === "kitty") setCapabilities(before);
			if (terminal instanceof ProcessTerminal) terminal.onSixelCapability = undefined;
			if (worker) void worker.terminate();
			failed();
		},
	};
}
