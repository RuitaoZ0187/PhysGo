import { stripVTControlCharacters } from "node:util";
import { copyToClipboard, type Theme } from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	matchesKey,
	type TUI,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { collectPreviewEntries, type InjectedReference, type UsageCategory } from "@physgo/context-view";
import { redactRuntimeErrorText } from "@physgo/runtime";
import { BlockNavigator, layoutPreviewBlocks } from "@physgo/ui/context-blocks";
import { markerLegendLines } from "@physgo/ui/context-markers";
import { formatPercent, formatTokens } from "./context-dashboard.ts";

import { contextSearch } from "./context-search.ts";
import { createScrollRail } from "./scroll-rail.ts";

const allowed = new Set([
	"system-prompt",
	"skills",
	"built-in-tools",
	"custom-tools",
	"mcp-tools",
	"user-messages",
	"assistant-messages",
]);
const clean = (value: string) =>
	redactRuntimeErrorText(
		stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === "\n" ? ch : " ")),
		65536,
	);

type PreviewPart = { title: string; body: string; tokens: number; references?: readonly InjectedReference[] };
function annotated(part: PreviewPart, theme: Theme) {
	let i = 0,
		result = "";
	for (const ref of part.references ?? []) {
		const label = clean(ref.source.label).replaceAll("\n", " ").slice(0, 120);
		const tool = ref.tool ? clean(ref.tool).replaceAll("\n", " ").slice(0, 120) : "";
		result +=
			part.body.slice(i, ref.start) +
			theme.fg("syntaxNumber", part.body.slice(ref.start, ref.end)) +
			theme.fg("borderMuted", "\u00a0<-\u00a0") +
			theme.fg("mdLink", label);
		if (tool) result += theme.fg("mdLinkUrl", `:${tool}`);
		if (ref.attribution === "guess") result += theme.fg("warning", "?");
		i = ref.end;
	}
	return result + part.body.slice(i);
}
export function previewSections(category: UsageCategory): PreviewPart[] {
	const parts: PreviewPart[] = [];
	if (!allowed.has(category.id))
		return [
			{ title: "Breakdown", body: "Only usage counts are available for this category.", tokens: category.tokens },
		];
	let remaining = 128000;
	for (const entry of collectPreviewEntries(category)) {
		const label = entry.breadcrumb.join(" · ");
		for (const section of entry.sections?.length
			? entry.sections
			: [{ label, text: entry.text, tokens: entry.tokens }]) {
			const repeated = "countedInSystemPrompt" in section && section.countedInSystemPrompt === true;
			if (!section.text || (section.tokens <= 0 && !repeated)) continue;
			const tool = category.id.endsWith("-tools") && label !== section.label ? `${label} › ` : "";
			const heading = clean(tool + section.label)
				.replaceAll("\n", " ")
				.slice(0, 180);
			const title = repeated ? `${heading} · counted in System Prompt` : heading;
			const sanitized = clean(section.text);
			const trimmed = sanitized.replace(/^\n+/, "");
			const offset = sanitized.length - trimmed.length;
			const body = trimmed.trimEnd().slice(0, remaining);
			// Never split before redaction. A normalized or truncated line may no longer agree with the measured offsets.
			const refs =
				sanitized === section.text && "injectedReferences" in section ? section.injectedReferences : undefined;
			const references: InjectedReference[] = [];
			let last = 0;
			for (const ref of refs ?? []) {
				if (references.length >= 512 || ref.start < last || ref.end <= ref.start || ref.end > body.length + offset)
					continue;
				references.push({ ...ref, start: Math.max(0, ref.start - offset), end: ref.end - offset });
				last = ref.end;
			}
			parts.push({ title, body, tokens: section.tokens, ...(references.length ? { references } : {}) });
			remaining -= title.length + body.length + 32;
			if (remaining <= 0) {
				parts.push({ title: "Preview limit reached", body: "", tokens: 0 });
				return parts;
			}
		}
	}
	return parts;
}

export function showMainDetail(
	category: UsageCategory,
	windowSize: number,
	tui: TUI,
	theme: Theme,
	detailWidth: (columns: number, rows: number) => number,
	signal: AbortSignal,
	copy = copyToClipboard,
	onClose?: () => void,
): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	const parts = previewSections(category);
	const provenance = parts.some((p) => p.references?.length);
	const guessed = parts.some((p) => p.references?.some((r) => r.attribution === "guess"));
	const heading = clean(category.label).replaceAll("\n", " ");
	const stats =
		formatTokens(category.tokens) + (windowSize > 0 ? ` · ${formatPercent(category.tokens / windowSize)}` : "");
	let scroll = 0,
		page = 1,
		lastWidth = 0,
		notice = "",
		closed = false;
	type Line = { s: string; header?: boolean; title?: string; name?: string; marker?: boolean };
	let body: Line[] = [];
	const tools = category.id.endsWith("-tools");
	const counted = tools && parts.some((part) => part.title.endsWith(" · counted in System Prompt"));
	const navigator = new BlockNavigator();
	const paintName = (name: string, line: string) =>
		theme.fg("dim", "[") + theme.fg("mdHeading", theme.bold(name)) + theme.fg("dim", line.slice(name.length + 1));
	let layout = layoutPreviewBlocks([]);
	let blocks: Line[][] = [];
	let originals: PreviewPart[][] = [];
	let expanded: number | undefined;
	let lastPinned = false;
	let topRows = 0,
		lastCap = -1;
	function switchBlock(index?: number) {
		expanded = index;
		scroll = 0;
		lastWidth = 0;
		redraw();
	}
	const search = contextSearch(theme);
	const rail = createScrollRail();
	const grouped = () => tools && expanded === undefined && !search.shown;
	function seek(next: number) {
		if (grouped()) navigator.seek(next);
		scroll = next;
		redraw();
	}
	let searchable: string[] = [];
	function redraw() {
		scroll = Math.max(0, Math.min(scroll, body.length - page));
		if (!closed) tui.requestRender();
	}
	return new Promise<void>((resolve) => {
		function close() {
			if (closed) return;
			closed = true;
			signal.removeEventListener("abort", close);
			overlay.hide();
			onClose?.();
			resolve();
		}
		const component = {
			...rail.selection,
			capturesViewportInput: true,
			invalidate() {
				lastWidth = 0;
			},
			render(width: number) {
				const rows = Math.max(1, tui.terminal.rows);
				const padding = width > 15 ? "    " : "";
				const inner = Math.max(1, width - Math.max(1, 2 * padding.length + Number(tools)));
				// pi-clean fits two complete blocks before imposing the ten-line cap.
				const notes =
					counted && rows >= 16 && width >= 32
						? markerLegendLines(theme, ["counted-in-system-prompt"], width - 4).map((line) => `  ${line}`)
						: [];
				if (notes.length + 14 > rows) notes.length = 0;
				const pinned = expanded !== undefined && rows >= 16;
				const cap = Math.max(4, Math.min(10, Math.floor((rows - 14 - notes.length - Number(!!notes.length)) / 2)));
				if (lastWidth !== width || (tools && (lastCap !== cap || lastPinned !== pinned))) {
					lastPinned = pinned;
					lastCap = cap;
					lastWidth = width;
					body = [];
					blocks = [];
					originals = [];
					let block = body,
						total = 0;
					for (const part of parts) {
						let title = part.title;
						if (tools) {
							const [name, ...rest] = title.split(" › ");
							if (block[0]?.name !== name || !block.length) {
								total = 0;
								block = [{ name, s: "" }];
								blocks.push(block);
								originals.push([]);
							} else block.push({ s: "" }, { s: "" });
							originals.at(-1)!.push(part);
							total += part.tokens;
							block[0]!.s = `[${name}] ${formatTokens(total)}`;
							title = rest.join(" › ").replace(/ · counted in System Prompt$/, "");
						}
						if (title) {
							const count = tools || part.tokens ? ` · ${part.tokens.toLocaleString("en-US")} tokens` : "";
							const note =
								tools && part.title.endsWith(" · counted in System Prompt")
									? " · Counted in System Prompt"
									: "";
							block.push({ s: title + count + note, header: true, title });
						}
						for (const s of wrapTextWithAnsi(annotated(part, theme), inner)) block.push({ s });
						if (!tools) block.push({ s: "" }, { s: "" });
					}
					if (grouped()) {
						const previews = blocks.map((lines) =>
							lines.length <= cap + 1
								? lines
								: [...lines.slice(0, cap + 1), { s: `… +${lines.length - cap - 1} lines`, marker: true }],
						);
						layout = layoutPreviewBlocks(previews.map((lines) => lines.length));
						body = layout.lines.map((ref) => (ref ? previews[ref.blockIndex]![ref.lineIndex]! : { s: "" }));
					} else if (tools)
						body = expanded === undefined ? blocks.flat() : (blocks[expanded]?.slice(pinned ? 1 : 0) ?? []);
					searchable = body.map((line) => stripVTControlCharacters(line.s));
				}
				const rule = theme.fg("border", "─".repeat(width));
				const title =
					"  " +
					theme.bold(heading) +
					" ".repeat(Math.max(1, width - visibleWidth(heading) - stats.length - 5)) +
					theme.fg("muted", stats);
				const preview = search.render(searchable, width, rows, scroll);
				const hint = preview.hint;

				const top = rows >= 12 ? [rule, "", title, "", ...preview.top] : [title, ...preview.top];
				const fixed = expanded !== undefined && pinned ? blocks[expanded]?.[0] : undefined;
				if (fixed?.name) top.push(padding + paintName(fixed.name, fixed.s), "");
				const bottom =
					rows >= 12 ? ["", theme.fg("dim", `  ${notice}`), "", theme.fg("dim", `  ${hint}`), "", rule] : [hint];
				if (notes.length) bottom.splice(0, 2, theme.fg("dim", `    ${notice}`), "", ...notes);
				else if (provenance && rows >= 14) {
					bottom.splice(
						0,
						2,
						theme.fg("dim", `    ${notice}`),
						"",
						theme.fg("dim", "  - ") +
							theme.fg("syntaxNumber", "Highlighted") +
							theme.fg("dim", " · Added instructions"),
					);
					if (guessed) bottom.splice(3, 0, theme.fg("warning", "  ? Inferred"));
				}
				page = Math.max(1, rows - top.length - bottom.length);
				topRows = top.length;
				if (grouped()) {
					navigator.setExtent(layout, page);
					scroll = navigator.offset;
				} else scroll = preview.offset(page);
				scroll = Math.max(0, Math.min(scroll, body.length - page));
				const lines = Array.from({ length: page }, (_, i) => {
					const line = body[scroll + i];
					if (!line) return "";

					const selected = grouped() && layout.lines[scroll + i]?.blockIndex === navigator.selected;
					const gutter = selected && padding ? theme.fg("accent", "  ┃ ") : padding;
					if (line.name) return gutter + paintName(line.name, line.s);
					const indent = gutter + (tools && padding ? "  " : "");
					if (line.marker)
						return (
							indent + theme.fg("dim", line.s) + (selected ? theme.fg("accent", " · Enter - View Content") : "")
						);
					if (line.header && line.title)
						return (
							indent +
							theme.fg("accent", theme.bold(line.title)) +
							theme.fg("muted", line.s.slice(line.title.length))
						);
					return indent + search.highlight(line.s, scroll + i);
				});
				if (!notice && rows >= 12)
					bottom[notes.length || (provenance && rows >= 14) ? 0 : 1] = theme.fg(
						"dim",
						grouped()
							? `    (${navigator.blockCount ? navigator.selected + 1 : 0}/${navigator.blockCount})`
							: `    (${Math.min(body.length, scroll + page)}/${body.length})`,
					);
				const frame = [...top, ...lines, ...bottom].slice(0, rows).map((s) => {
					const fitted = truncateToWidth(s, width);
					return fitted + " ".repeat(Math.max(0, width - visibleWidth(fitted)));
				});
				return rail.paint(frame, {
					width,
					top: top.length,
					height: page,
					total: body.length,
					offset: scroll,
					theme,
				});
			},
			handleInput(data: string) {
				if (isKeyRelease(data)) return;
				notice = "";
				if (grouped() && blocks.length) {
					if (matchesKey(data, "enter")) return switchBlock(navigator.selected);
					if (matchesKey(data, "up") || data === "k") {
						navigator.stepBack();
						return redraw();
					}
					if (matchesKey(data, "down") || data === "j") {
						navigator.stepForward();
						return redraw();
					}
					if (matchesKey(data, "home")) {
						navigator.moveToFirst();
						return redraw();
					}
					if (matchesKey(data, "end")) {
						navigator.moveToLast();
						return redraw();
					}
					if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
						navigator.page(matchesKey(data, "pageUp") ? -1 : 1);
						return redraw();
					}
				}
				const wasSearching = search.shown;
				// Pi PreviewScroller keeps one line of overlap in full content.
				const step = Math.max(1, page - 1);
				if (matchesKey(data, "pageUp")) scroll -= step;
				else if (matchesKey(data, "pageDown")) scroll += step;
				else if (matchesKey(data, "up")) scroll--;
				else if (matchesKey(data, "down")) scroll++;
				else if (search.input(data, scroll)) {
					if (tools && wasSearching !== search.shown) lastWidth = 0;
					return redraw();
				} else if (matchesKey(data, "escape")) return expanded === undefined ? close() : switchBlock();
				else if (data === "c" || data === "C") {
					const text = (expanded === undefined ? parts : (originals[expanded] ?? []))
						.map((x) => `${x.title}\n${x.body}`)
						.join("\n\n");
					void Promise.resolve()
						.then(() => copy(text))
						.then(
							() => {
								notice = "Copied";
							},
							() => {
								notice = "Clipboard unavailable";
							},
						)
						.finally(redraw);
				} else if (data === "k") scroll--;
				else if (data === "j") scroll++;
				else if (matchesKey(data, "home")) scroll = 0;
				else if (matchesKey(data, "end")) scroll = body.length;
				else return;
				redraw();
			},
			handleMouse(event: TuiMouseEvent) {
				const hit = rail.mouse(event, seek);
				if (hit) return hit;
				if (
					grouped() &&
					event.type === "press" &&
					event.button === "left" &&
					event.y >= topRows &&
					event.y < topRows + page
				) {
					const ref = layout.lines[scroll + event.y - topRows];
					if (ref) {
						navigator.select(ref.blockIndex);
						if (body[scroll + event.y - topRows]?.marker) {
							switchBlock(ref.blockIndex);
							return { handled: true };
						}
						redraw();
					}
				}
				if (
					event.type === "drag" ||
					event.type === "release" ||
					(event.type === "press" && event.button === "left")
				)
					return;
				if (event.type === "wheel" && event.wheelDelta) {
					seek(scroll + event.wheelDelta);
				}
				return { handled: true };
			},
		};
		const overlay = tui.showOverlay(component, {
			anchor: "top-left",
			get width() {
				return detailWidth(tui.terminal.columns, tui.terminal.rows);
			},
		});
		signal.addEventListener("abort", close, { once: true });
	});
}
