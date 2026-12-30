import { stripVTControlCharacters } from "node:util";
import { copyToClipboard, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	getKeybindings,
	isKeyRelease,
	matchesKey,
	type TUI,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { normalizeInlineText } from "@physgo/context-view";
import { redactRuntimeErrorText } from "@physgo/runtime";
import type { ActivityLine } from "@physgo/subagents";
import { agentCategories, childEntryUsage } from "@physgo/subagents";
import { DEFAULT_ICON_STYLE } from "@physgo/ui/context-config";
import {
	contextDiagnostics,
	contextSummary,
	contextWarnings,
	DETAILS,
	formatPercent,
	formatTokens,
} from "./context-dashboard.ts";
import { paintContextCategory, renderContextMap } from "./context-map.ts";
import { contextSearch } from "./context-search.ts";
import { type ContextUsageDisplay, createContextSettingsReader } from "./context-usage.ts";
import { createScrollRail } from "./scroll-rail.ts";

export type { ContextUsageDisplay } from "./context-usage.ts";

const number = new Intl.NumberFormat("en-US").format;
const percentage = (n: number, total: number) => `${((100 * n) / total).toFixed(1)}%`;
const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));

/** This separate, parent-owned port cannot be populated by payloads in worker usage. */
function publicEntries(rows: readonly ActivityLine[], id: string) {
	const role = id === "user-messages" ? "user" : id === "assistant-messages" ? "assistant" : undefined;
	if (!role) return [];
	const result: { text: string; timestamp?: number; truncated?: boolean }[] = [];
	let remaining = 64000;
	for (const row of rows) {
		if (row.speaker !== role || row.toolId !== undefined) continue;
		// Only the parent can attach a live dispatch card. Apply the same redaction,
		// control removal and preview budget before rendering, searching or copying it.
		const source =
			role === "user" && row.forkCard?.pack.startsWith("[PhysGo subagent task]\n") ? row.forkCard.pack : row.text;
		const text = redactRuntimeErrorText(
			stripVTControlCharacters(source).replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === "\n" ? ch : " ")),
			16100,
		);
		if (!text) continue;
		if (text.length > remaining) {
			result.push({ text: "Preview limit reached", truncated: true });
			break;
		}
		result.push({ text, timestamp: row.timestamp });
		remaining -= text.length;
	}
	return result;
}

export function visibleMessages(rows: readonly ActivityLine[], id: string) {
	return publicEntries(rows, id).map((item) => item.text);
}

function messageHeader(theme: Theme, role: string, timestamp: number | undefined, entryCount: boolean) {
	const date = timestamp === undefined ? undefined : new Date(timestamp);
	const pad = (value: number) => String(value).padStart(2, "0");
	const stamp =
		date && Number.isFinite(date.getTime())
			? `[${pad(date.getDate())}-${pad(date.getMonth() + 1)}-${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}] `
			: "";
	return (
		theme.fg("dim", `${stamp}[`) + theme.fg("mdHeading", theme.bold(role)) + theme.fg("dim", entryCount ? "] 1" : "]")
	);
}

export function showContextUsage(
	data: ContextUsageDisplay,
	tui: TUI,
	theme: Theme,
	mount: (component: Component) => () => void,
	signal: AbortSignal,
	copy = copyToClipboard,
	visibleActivity: readonly ActivityLine[] = [],
): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	// Worker snapshots are count-only. Use the same allowlist for rendering, search and clipboard.
	const counts =
		data.childSource === "entries" ? (childEntryUsage(data)?.categories ?? []) : agentCategories(data.categories);
	const config = createContextSettingsReader(data.agentDir)();
	const estimated = counts.reduce((sum, category) => sum + category.tokens, 0);
	const title = data.title ? normalizeInlineText(data.title.replace(/[\p{Cc}\p{Cf}]/gu, " ")) : "Context Usage";
	const history = data.childSource === "history";
	const diagnostic = data.initialCategoryId === DETAILS;
	const categories = diagnostic
		? [{ id: DETAILS, label: "Context details", tokens: 0, itemCount: undefined }]
		: counts;
	const usage = contextSummary(data, estimated);
	const summary = [usage, ...contextWarnings(data)];
	if (!history && data.modelLabel) summary.push(data.modelLabel);
	const details = categories.map((category) => {
		if (diagnostic) return contextDiagnostics(data).map((s) => redactRuntimeErrorText(stripVTControlCharacters(s)));
		const lines = history ? ["Saved messages only"] : [`~${number(category.tokens)} estimated tokens`];
		if (estimated > 0) lines.push(`${percentage(category.tokens, estimated)} of the local estimate`);
		if (data.window > 0) lines.push(`${percentage(category.tokens, data.window)} of the context window`);
		if (category.itemCount !== undefined)
			lines.push(number(category.itemCount) + (category.itemCount === 1 ? " context item" : " context items"));
		return lines;
	});
	const messages = new Map<string, ReturnType<typeof publicEntries>>();
	function preview(index: number) {
		const category = categories[index];
		if (!category) return [];
		let lines = messages.get(category.id);
		if (!lines) {
			lines = publicEntries(visibleActivity, category.id).map((item) => ({
				...item,
				text: item.text.replace(/^[^·\n]{1,64} · /u, ""),
			}));
			messages.set(category.id, lines);
		}
		return lines;
	}
	const initial = categories.findIndex(({ id }) => id === data.initialCategoryId);
	let selected = Math.max(0, initial);
	let detail = initial >= 0;
	let page = 1,
		scroll = 0,
		maxScroll = 0;
	const search = contextSearch(theme);
	const rail = createScrollRail();
	let notice = "",
		closed = false;
	const visibleRows = new Map<number, number>();
	let categoryRoom = 0;
	let mapWidth = 0;
	let wrapped: { index: number; width: number; lines: string[]; badgeRows: Map<number, string> } | undefined;
	let map: ReturnType<typeof renderContextMap>;

	let copyRequest = 0;
	const redraw = () => {
		if (!closed) tui.requestRender();
	};
	function reset() {
		search.clear();
		scroll = 0;
		notice = "";
		visibleRows.clear();
		copyRequest++;
		redraw();
	}
	function copySelected() {
		const category = categories[selected];
		if (!category) return;
		const shown = detail ? preview(selected) : [];
		const value = shown.length
			? shown.map((item) => item.text).join("\n\n")
			: [category.label, ...(details[selected] ?? [])].join("\n");
		const request = ++copyRequest;
		void Promise.resolve()
			.then(() => copy(value))
			.then(
				() => {
					if (request === copyRequest) notice = shown.length ? "Copied visible messages" : "Copied usage counts";
				},
				() => {
					if (request === copyRequest) notice = "Clipboard unavailable";
				},
			)
			.finally(redraw);
	}
	function move(step: number) {
		if (detail || !categories.length) scroll = clamp(scroll + step, maxScroll);
		else selected = clamp(selected + step, categories.length - 1);
		redraw();
	}
	return new Promise<void>((resolve) => {
		function close() {
			if (closed) return;
			closed = true;
			signal.removeEventListener("abort", close);
			unmount();
			resolve();
		}
		const component = {
			...rail.selection,
			capturesViewportInput: true,
			invalidate() {
				mapWidth = 0;
				wrapped = undefined;
			},
			render(width: number) {
				const rows = Math.max(1, tui.terminal.rows);
				const inset = width >= 45 ? "    " : width >= 12 ? " " : "";
				const inner = Math.max(1, width - Math.max(1, 2 * inset.length));
				// Match Pi's previewWrapWidth after the frame, while keeping the rail outside the text.
				const messageWidth = Math.max(1, inner - (inset.length === 4 ? 1 : 2));
				const chosen = categories[selected];
				const heading = detail && chosen ? chosen.label : title;
				const visible = detail && chosen ? preview(selected) : [];
				const metadata =
					detail && visible.length && chosen
						? history
							? "Saved messages only"
							: theme.fg("muted", formatTokens(chosen.tokens)) +
								(data.window > 0
									? theme.fg("dim", " · ") + theme.fg("muted", formatPercent(chosen.tokens / data.window))
									: "")
						: theme.fg("muted", detail ? title : usage);
				const edge = width >= 20 ? "  " : inset;
				const gap = width - 2 * edge.length - 1 - visibleWidth(heading) - visibleWidth(metadata);
				const titleLine =
					edge + theme.fg("text", theme.bold(heading)) + (gap > 1 ? " ".repeat(gap) + metadata : "");
				const rule = theme.fg("border", "─".repeat(width));
				const top = rows >= 16 ? [rule, "", titleLine, ""] : [titleLine];
				const bottom = rows >= 16 ? ["", "", "", "", "", rule] : [""];
				page = Math.max(1, rows - top.length - bottom.length);
				let body: string[] = [];
				let hint = categories.length ? "Enter Preview · C Copy counts · Esc Close" : "Esc Close";
				const append = (line: string) => body.push(...wrapTextWithAnsi(line, inner));
				visibleRows.clear();
				categoryRoom = 0;
				if (detail && chosen) {
					if (!wrapped || wrapped.index !== selected || wrapped.width !== width) {
						const lines: string[] = [];
						const badgeRows = new Map<number, string>();
						if (visible.length) {
							const role = chosen.id === "user-messages" ? "user" : "assistant";
							for (const { text, timestamp, truncated } of visible) {
								if (truncated) {
									lines.push(text);
									break;
								}
								const header = messageHeader(theme, role, timestamp, data.childSource === "entries");
								badgeRows.set(lines.length, header);
								lines.push(stripVTControlCharacters(header), "");
								for (const line of wrapTextWithAnsi(text, messageWidth)) lines.push(`  ${line}`);
								lines.push("", "");
							}
						} else {
							for (const item of details[selected] ?? []) lines.push(...wrapTextWithAnsi(item, inner));
							if (!diagnostic)
								lines.push(
									"",
									...wrapTextWithAnsi("Only usage counts are available for this child category.", inner),
								);
						}
						wrapped = { index: selected, width, lines, badgeRows };
					}
					body = wrapped.lines;
					const previewState = search.render(body, width, rows, scroll, visible.length ? "Copy" : "Copy counts");
					top.push(...previewState.top);
					page = Math.max(1, rows - top.length - bottom.length);
					scroll = previewState.offset(page);
					hint = previewState.hint;
				} else if (!categories.length) {
					for (const line of summary.slice(gap > 1 ? 1 : 0)) append(line);
					append(theme.fg("dim", "Context category breakdown unavailable."));
				} else {
					const header = summary
						.slice(gap > 1 ? 1 : 0)
						.flatMap((line) => wrapTextWithAnsi(theme.fg("muted", line), inner));
					if (!history && page > header.length + categories.length + config.mapSize.rows + 2 && inner > 8) {
						if (mapWidth !== inner) {
							mapWidth = inner;
							map = renderContextMap(
								{
									computedAt: new Date(0),
									categories,
									estimatedTokens: estimated,
									reported:
										data.window > 0
											? { contextWindow: data.window, tokens: data.tokens ?? undefined }
											: undefined,
									autoCompactReserveTokens: data.reserveTokens,
								},
								inner,
								theme,
								config,
							);
						}
						if (map) header.push("", ...map.lines, "");
					}
					header.push(theme.fg("mdHeading", "Categories"));
					body.push(...header.slice(0, Math.max(0, page - Math.min(categories.length, 3))));
					const room = page - body.length;
					categoryRoom = room;
					scroll = clamp(scroll, categories.length - room);
					if (selected < scroll) scroll = selected;
					else if (selected >= scroll + room) scroll = selected - room + 1;
					for (let index = scroll; index < Math.min(categories.length, scroll + room); index++) {
						const category = categories[index]!;
						const glyph = paintContextCategory(
							theme,
							config,
							category.id,
							DEFAULT_ICON_STYLE.full,
							"context.legend",
						);
						const marker = selected === index ? theme.fg("accent", "→") : " ";
						const label = `${marker} ${glyph} ${category.label}`;
						const stat = history ? `${category.itemCount ?? 0} saved` : `Est. ${number(category.tokens)}`;
						const space = Math.max(1, inner - visibleWidth(label) - stat.length);
						visibleRows.set(top.length + body.length, index);
						body.push(label + " ".repeat(space) + theme.fg("muted", stat));
					}
				}
				maxScroll = Math.max(0, body.length - page);
				if (detail || !categories.length) scroll = clamp(scroll, maxScroll);
				const offset = detail || !categories.length ? scroll : 0;
				const lines = Array.from({ length: page }, (_, i) => {
					const index = offset + i;
					const text = body[index] ?? "";
					return inset + (detail ? search.highlight(wrapped?.badgeRows.get(index) ?? text, index) : text);
				});
				const status = notice || (maxScroll > 0 ? `(${Math.min(body.length, offset + page)}/${body.length})` : "");
				if (bottom.length > 1) bottom[1] = theme.fg("dim", inset + status);
				bottom[bottom.length > 1 ? 3 : 0] = theme.fg("dim", edge + (bottom.length === 1 && notice ? notice : hint));
				const frame = [...top, ...lines, ...bottom].slice(0, rows).map((line) => {
					const fitted = truncateToWidth(line, width);
					return fitted + " ".repeat(Math.max(0, width - visibleWidth(fitted)));
				});
				return rail.paint(frame, {
					width,
					top: top.length + (categoryRoom ? page - categoryRoom : 0),
					height: categoryRoom || page,
					total: categoryRoom ? categories.length : body.length,
					offset: scroll,
					theme,
				});
			},
			handleInput(key: string) {
				if (isKeyRelease(key) || closed) return;
				const keys = getKeybindings();
				notice = "";
				const cancel = keys.matches(key, "tui.select.cancel");
				const enter = keys.matches(key, "tui.select.confirm");
				if (matchesKey(key, "up")) return move(-1);
				if (matchesKey(key, "down")) return move(1);
				if (matchesKey(key, "pageUp")) return move(-page);
				if (matchesKey(key, "pageDown")) return move(page);
				if (detail && search.input(key, scroll)) return redraw();
				if (cancel || matchesKey(key, "q")) {
					if (!detail || initial >= 0) return close();
					detail = false;
					return reset();
				} else if (!detail && categories.length && enter) {
					detail = true;
					return reset();
				} else if (key === "c" || key === "C") return copySelected();
				else if (keys.matches(key, "tui.select.up") || matchesKey(key, "k")) return move(-1);
				else if (keys.matches(key, "tui.select.down") || matchesKey(key, "j")) return move(1);
				else if (keys.matches(key, "tui.select.pageUp") || matchesKey(key, "ctrl+u")) return move(-page);
				else if (keys.matches(key, "tui.select.pageDown") || matchesKey(key, "ctrl+d")) return move(page);
				else if (matchesKey(key, "home")) return move(-Infinity);
				else if (matchesKey(key, "end")) return move(Infinity);
				else return;
			},
			handleMouse(event: TuiMouseEvent) {
				const hit = rail.mouse(event, (next) => {
					scroll = next;
					if (categoryRoom)
						selected = Math.max(scroll, Math.min(selected, scroll + categoryRoom - 1, categories.length - 1));
					redraw();
				});
				if (hit) return hit;
				if (
					event.type === "drag" ||
					event.type === "release" ||
					(event.type === "press" && event.button === "left")
				)
					return;
				if (event.type === "wheel" && event.wheelDelta) {
					move(detail || !categories.length ? event.wheelDelta : Math.sign(event.wheelDelta));
				} else if (event.type === "click" && event.button === "left" && !detail) {
					const index = visibleRows.get(event.y);
					if (index !== undefined) {
						selected = index;
						detail = true;
						reset();
					}
				}
				return { handled: true };
			},
		};
		const unmount = mount(component);
		if (signal.aborted) close();
		else signal.addEventListener("abort", close, { once: true });
	});
}
