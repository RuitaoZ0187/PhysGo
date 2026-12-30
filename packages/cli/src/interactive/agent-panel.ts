import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	compositeTuiLine,
	Input,
	matchesKey,
	type TUI,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { redactRuntimeErrorText } from "@physgo/runtime";
import {
	type AgentsPanel,
	PANEL_START_ROLES,
	type PanelStartRole,
	rolePrompt,
	type SubagentAgentInfo,
	workerPromptHeader,
} from "@physgo/subagents";
import {
	agentStatusColor,
	agentStatusGlyph,
	formatCacheContext,
	matchesAppAction,
	renderSplitDivider,
	type SidebarSectionDefinition,
} from "@physgo/ui";
import { renderSubagentsOverview } from "@physgo/ui/agent-overview";
import { createContextDashboard, DETAILS } from "./context-dashboard.ts";
import { createDiscussionComposer } from "./discussion-editor.ts";
import { createActivityTranscript, type OpenChildContext } from "./discussion-section.ts";

interface ScrollbarSpec {
	kind: "transcript" | "dock";
	top: number;
	height: number;
	contentRows: number;
	viewportRows: number;
	scrollTop: number;
	maxScroll: number;
	maxThumbTop: number;
	thumbTop: number;
	thumbHeight: number;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function safe(input: string) {
	return redactRuntimeErrorText(input).replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

const START_TASK_LIMIT = 4000;

export function createAgentSection(
	tui: TUI,
	theme: Theme,
	panel: () => AgentsPanel | undefined,
	split: () => boolean,
	notify?: (s: string) => void,
	inspect?: OpenChildContext,
	agentDir?: string,
	focusDetail?: () => void,
	spinner?: () => string,
) {
	let owner: AgentsPanel | undefined;
	let selected: string | undefined;
	let reveal: number | undefined;
	let open = false,
		context = false,
		// Preserve initial category navigation until transcript focus is explicit.
		explicitTranscript = false,
		editing = false,
		draftParked = false,
		offset = 0;
	let pending = new Set<string>();
	let composeMode: "followup" | "inject" = "followup";
	const stopping = new Map<string, AgentsPanel>();
	const startInput = new Input({
		prompt: theme.fg("accent", " Task: "),
		placeholder: "Enter a task or paste text",
		placeholderStyle: (text) => theme.fg("dim", text),
	});
	startInput.focused = true;
	let starting = false;
	let startRoleIndex = 0;
	let startPending = false;
	let startError: string | undefined;
	let startToken = 0;
	let startPasting = false;
	let startPasteBuffer = "";
	let hits = new Map<number, string>();
	const expandedContext = new Set<string>();
	let contextHeaderRow = -1;
	function toggleContextCard(alias: string) {
		if (expandedContext.has(alias)) expandedContext.delete(alias);
		else expandedContext.add(alias);
	}
	const toolRows = new Map<number, number>();
	let pendingFold: number | undefined;
	const transcript = createActivityTranscript(theme, true);
	let category = 0;
	let dockScroll = 0;
	let dockHeightPref = 11;
	let dividerRow = -1;
	let dockStart = -1;
	let lastHeight = 0;
	let transcriptStart = 0,
		transcriptRoom = 0;
	let lastDockHeight = 0;
	let lastWidth = 80;
	let lastTranscriptScrollbar: ScrollbarSpec | undefined;
	let lastDockScrollbar: ScrollbarSpec | undefined;
	let scrollbarDrag: { kind: "transcript" | "dock"; startScreenY: number; startThumbOffset: number } | undefined;
	let scrollbarHover: "transcript" | "dock" | undefined;

	let lastJumpButton: { row: number; col: number; width: number } | undefined;
	function scrollbarGeometry(
		kind: "transcript" | "dock",
		top: number,
		height: number,
		contentRows: number,
		viewportRows: number,
		scrollTop: number,
	): ScrollbarSpec | undefined {
		if (height <= 0) return undefined;
		const thumbHeight =
			contentRows > viewportRows
				? Math.max(1, Math.min(height - 1, Math.max(2, Math.round((height * height) / contentRows))))
				: 0;
		const maxThumbTop = Math.max(0, height - thumbHeight);
		const maxScroll = Math.max(0, contentRows - viewportRows);
		const thumbOffset = maxScroll === 0 ? 0 : Math.round((scrollTop / maxScroll) * maxThumbTop);
		return {
			kind,
			top,
			height,
			contentRows,
			viewportRows,
			scrollTop,
			maxScroll,
			maxThumbTop,
			thumbTop: top + thumbOffset,
			thumbHeight,
		};
	}

	function scrollbarSpecAt(column: number, row: number): ScrollbarSpec | undefined {
		if (column !== lastWidth - 1 || typeof row !== "number") return undefined;
		for (const spec of [lastTranscriptScrollbar, lastDockScrollbar]) {
			if (!spec) continue;
			if (row >= spec.top && row < spec.top + spec.height) return spec;
		}
		return undefined;
	}

	function scrollbarCell(theme: Theme, spec: ScrollbarSpec | undefined, row: number): string {
		if (!spec || row < spec.top || row >= spec.top + spec.height) return " ";
		const isThumb = row >= spec.thumbTop && row < spec.thumbTop + spec.thumbHeight;
		const glyph = isThumb ? (scrollbarDrag?.kind === spec.kind ? "█" : "┃") : "│";
		const styled = theme.fg(isThumb ? "scrollbarThumb" : "scrollbarTrack", glyph);
		return isThumb && scrollbarHover === spec.kind && typeof theme.bold === "function" ? theme.bold(styled) : styled;
	}

	function withScrollbar(line: string, width: number, glyph: string): string {
		const contentWidth = Math.max(0, width - 1);
		const clipped = truncateToWidth(line, contentWidth, "…");
		const pad = Math.max(0, contentWidth - visibleWidth(clipped));
		return `${clipped}${" ".repeat(pad)}${glyph}`;
	}

	function setScrollbarScroll(kind: "transcript" | "dock", scrollTop: number, maxScroll: number) {
		const next = clamp(Math.round(scrollTop), 0, maxScroll);
		if (kind === "transcript") offset = next;
		else dockScroll = next;
	}
	let drag: { startY: number; height: number; moved: boolean } | undefined;
	let selectedCategoryId: string | undefined;
	let categoryRows = new Map<number, string>();
	let categoryIds: readonly { id: string }[] = [];
	const dashboard = createContextDashboard(agentDir);
	const dockRows = new Map<number, string | undefined>();
	function toggle(row: number) {
		if (row >= 0 && row === contextHeaderRow && selected && owner === panel() && open) {
			toggleContextCard(selected);
			context = false;
			explicitTranscript = true;
			return true;
		}
		if (selected && owner === panel() && open && dockRows.has(row)) {
			selectedCategoryId = dockRows.get(row);
			context = true;
			inspect?.(selected, selectedCategoryId);
			return true;
		}
		const id = toolRows.get(row);
		if (!selected || id === undefined || owner !== panel() || !open) return false;
		context = false;
		explicitTranscript = true;
		pendingFold = id;
		owner?.toggleTools(selected, id);
		return true;
	}
	function canStart() {
		return typeof owner?.start === "function";
	}
	function canStop() {
		return typeof owner?.stop === "function";
	}
	function canSend() {
		return typeof owner?.send === "function";
	}
	function actionError(error: unknown): string {
		const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
		return safe(message).trim() || "Agent action failed. Check permissions and agent status.";
	}
	function resetDetail() {
		open = context = explicitTranscript = editing = draftParked = false;
		contextHeaderRow = -1;

		offset = 0;
		category = 0;
		dockScroll = 0;
		selectedCategoryId = undefined;
		drag = undefined;
		scrollbarDrag = undefined;
		scrollbarHover = undefined;
		lastJumpButton = undefined;
		lastTranscriptScrollbar = lastDockScrollbar = undefined;
		dockRows.clear();
		toolRows.clear();
	}
	function clearStart() {
		startToken += 1;
		starting = false;
		startPending = false;
		startError = undefined;
		startRoleIndex = 0;
		startPasting = false;
		startPasteBuffer = "";
		startInput.setValue("");
	}
	function reset() {
		resetDetail();
		clearStart();
	}
	function cleanStartPaste(text: string): string {
		return text
			.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
			.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
			.replace(/\p{Cf}/gu, "");
	}
	function trimStartInput() {
		const value = startInput.getValue();
		if (value.length > START_TASK_LIMIT) startInput.setValue(value.slice(0, START_TASK_LIMIT));
	}
	function feedStartInput(data: string) {
		let rest = data;
		while (rest.length > 0) {
			if (!startPasting) {
				const begin = rest.indexOf("\x1b[200~");
				if (begin === -1) {
					if (rest.includes("\x1b") || /[\u0000-\u001f\u007f-\u009f]/u.test(rest)) startInput.handleInput(rest);
					else startInput.handleInput(cleanStartPaste(rest));
					trimStartInput();
					return;
				}
				if (begin > 0) {
					const prefix = rest.slice(0, begin);
					if (prefix.includes("\x1b") || /[\u0000-\u001f\u007f-\u009f]/u.test(prefix))
						startInput.handleInput(prefix);
					else startInput.handleInput(cleanStartPaste(prefix));
				}
				startPasting = true;
				startPasteBuffer = "";
				rest = rest.slice(begin + 6);
			} else {
				const end = rest.indexOf("\x1b[201~");
				if (end === -1) {
					startPasteBuffer += rest;
					return;
				}
				startPasteBuffer += rest.slice(0, end);
				const pasted = cleanStartPaste(startPasteBuffer).replace(/\r\n?/g, "\n");
				if (pasted) startInput.handleInput(`\x1b[200~${pasted}\x1b[201~`);
				startPasting = false;
				startPasteBuffer = "";
				trimStartInput();
				rest = rest.slice(end + 6);
			}
		}
	}
	function cycleStartRole(delta: number) {
		const count = PANEL_START_ROLES.length;
		startRoleIndex = (startRoleIndex + delta + count) % count;
	}
	function beginStart() {
		if (!canStart()) return false;
		resetDetail();
		clearStart();
		starting = true;
		offset = 0;
		startInput.focused = true;
		tui.requestRender();
		return true;
	}
	async function submitStart(role: PanelStartRole, task: string) {
		const target = owner;
		if (!target || typeof target.start !== "function" || startPending) return;
		const token = ++startToken;
		startPending = true;
		startError = undefined;
		tui.requestRender();
		try {
			const result = await target.start(role, task);
			if (token !== startToken || target !== panel()) return;
			if (result.ok) {
				const alias = result.alias;
				clearStart();
				const snapshot = overview();
				if (snapshot?.agents.some((agent) => agent.alias === alias)) selected = alias;
				notify?.(`Started ${alias}`);
			} else {
				startError = safe(result.error || "Agent start failed.");
				notify?.(startError);
			}
		} catch (error) {
			if (token !== startToken || target !== panel()) return;
			startError = actionError(error);
			notify?.(startError);
		} finally {
			if (token === startToken) {
				startPending = false;
				if (target === panel()) tui.requestRender();
			}
		}
	}
	async function stopCurrent() {
		const a = current(),
			target = owner;
		if (!a || !target || typeof target.stop !== "function") return;
		if (stopping.get(a.alias) === target) return;
		const alias = a.alias;
		stopping.set(alias, target);
		tui.requestRender();
		try {
			await target.stop(alias);
			if (target !== panel()) return;
			notify?.(`Stopped ${alias}`);
		} catch (error) {
			if (target !== panel()) return;
			notify?.(`Stop failed: ${actionError(error)}`);
		} finally {
			if (stopping.get(alias) === target) stopping.delete(alias);
			if (target === panel()) tui.requestRender();
		}
	}
	function handleStartInput(data: string): boolean {
		if (startPending) return true;
		if (matchesKey(data, "escape")) {
			clearStart();
			tui.requestRender();
			return true;
		}
		if (matchesKey(data, "enter")) {
			const task = startInput.getValue().trim();
			if (!task) {
				startError = "Enter a task before starting.";
				notify?.(startError);
				tui.requestRender();
				return true;
			}
			void submitStart(PANEL_START_ROLES[startRoleIndex] ?? PANEL_START_ROLES[0], task);
			return true;
		}
		if (matchesKey(data, "up") || matchesKey(data, "shift+tab")) {
			cycleStartRole(-1);
			tui.requestRender();
			return true;
		}
		if (matchesKey(data, "down") || matchesKey(data, "tab")) {
			cycleStartRole(1);
			tui.requestRender();
			return true;
		}
		if (matchesKey(data, "left") || matchesKey(data, "right")) {
			if (!startInput.getValue()) {
				cycleStartRole(matchesKey(data, "left") ? -1 : 1);
				tui.requestRender();
				return true;
			}
		}
		if (startInput.getValue().length === 0 && (data === "1" || data === "2" || data === "3")) {
			const index = Number(data) - 1;
			if (index >= 0 && index < PANEL_START_ROLES.length) {
				startRoleIndex = index;
				tui.requestRender();
				return true;
			}
		}
		if (matchesKey(data, "ctrl+c")) {
			if (startInput.getValue()) {
				startInput.setValue("");
				startError = undefined;
			} else clearStart();
			tui.requestRender();
			return true;
		}
		if (data.includes("\x1b[200~") || startPasting) {
			feedStartInput(data);
			tui.requestRender();
			return true;
		}
		feedStartInput(data);
		tui.requestRender();
		return true;
	}
	function overview() {
		const next = panel();
		if (next !== owner) {
			reset();
			owner = next;
			expandedContext.clear();
			dockHeightPref = (next?.contextDockHeight?.() ?? 10) + 1;
			selected = undefined;
			pending = new Set();
			composer.reset();
			hits.clear();
		}
		const snapshot = owner?.overview();
		const list = snapshot?.agents ?? [];
		if (!list.some((a) => a.alias === selected)) {
			resetDetail();
			selected = list[0]?.alias;
		}
		return snapshot;
	}
	function agents() {
		return overview()?.agents ?? [];
	}
	function current() {
		return agents().find((a) => a.alias === selected);
	}
	function show(alias: string) {
		if (!agents().some((a) => a.alias === alias)) return false;
		reset();
		selected = alias;
		open = true;
		reveal = split() ? undefined : 0;
		return true;
	}
	async function deliver(message: string, mode: "followup" | "inject" | "interrupt") {
		const a = current(),
			target = owner;
		if (!a || !target || typeof target.send !== "function" || pending.has(a.alias)) return;
		const busy = pending;
		busy.add(a.alias);
		try {
			await target.send(a.alias, message, mode);
			if (target !== panel()) return;
			if (selected === a.alias && (mode === "followup" || mode === "inject")) editing = false;
			notify?.(
				(mode === "interrupt" ? "Interrupt requested for " : mode === "inject" ? "Injected into " : "Sent to ") +
					a.alias,
			);
		} catch (error) {
			if (target !== panel()) return;
			if (mode === "followup" || mode === "inject") composer.restore(a.alias, message);
			notify?.(
				(mode === "interrupt" ? "Interrupt failed: " : mode === "inject" ? "Inject failed: " : "Send failed: ") +
					actionError(error),
			);
		} finally {
			busy.delete(a.alias);
			if (target === panel()) tui.requestRender();
		}
	}
	const composer = createDiscussionComposer(
		tui,
		theme,
		() => (editing ? selected : undefined),
		(text) => void deliver(text, composeMode),
		undefined,
		undefined,
		undefined,
		(alias) => selected === alias && current()?.status === "running",
		spinner,
	);
	function scroll(delta: number) {
		offset = Math.max(0, offset + delta);
	}
	function detail(width: number, height: number) {
		const a = current();
		if (!a || !open) return [];
		const fit = (s: string) => truncateToWidth(s, width, "…");
		const displayStatus = a.interrupted ? "interrupted" : a.status;
		const statusColor = agentStatusColor(displayStatus);
		const label = a.label ? ` · ${safe(a.label)}` : "";
		const isStopping = stopping.get(a.alias) === owner;
		const title = fit(
			theme.fg(statusColor, theme.bold(a.alias + label)) +
				"  " +
				theme.fg(statusColor, `${agentStatusGlyph(displayStatus)} ${displayStatus}`) +
				(a.stopped ? theme.fg(statusColor, " · stopped") : "") +
				(pending.has(a.alias) ? " · pending" : "") +
				(isStopping ? " · Stopping…" : ""),
		);
		const modeHint = editing
			? fit(
					theme.fg(
						composeMode === "inject" ? "warning" : "dim",
						composeMode === "inject"
							? " Inject · No new turn · Enter Send · Esc Back"
							: " Follow-up · Enter Send · Esc Back",
					),
				)
			: undefined;
		const footer = editing
			? [...(modeHint ? [modeHint] : []), ...composer.render(width, Math.max(1, height - (modeHint ? 2 : 1)))]
			: [];
		if (draftParked && editing)
			footer.unshift(fit(theme.fg("dim", "Draft saved · Click details or press m to resume")));
		const stats = owner?.usage(a.alias);
		lastHeight = height;
		lastWidth = width;
		const info =
			stats && stats.tokens !== null && stats.window > 0
				? formatCacheContext(stats.cachePercent, (100 * stats.tokens) / stats.window) +
					(stats.contextWarn ? " · WARN" : "")
				: stats?.childSource === "history"
					? "Saved messages only"
					: a.status === "offline"
						? "No history"
						: a.status === "running"
							? "Waiting for usage"
							: "Usage unavailable";
		const verdict = a.verdict ? ` · verdict=${a.verdict}` : "";
		const detailKeys = ["↑↓ Select", "Enter Open", "Tab Switch"];
		if (canSend() && (a.status === "running" || a.status === "idle" || a.suspended)) detailKeys.push("m Message");
		if (canSend()) detailKeys.push("i Inject");
		if (canStop() && !a.stopped) detailKeys.push("s Stop");
		detailKeys.push("Esc Back");
		const header = [
			title,
			fit(
				theme.fg("muted", safe(`${a.role} · ${a.route.provider}/${a.route.model} · ${a.route.thinking}`)) +
					theme.fg("dim", `  ${a.taskMode} · context=${a.contextMode}`),
			),
			fit(theme.fg(stats?.contextWarn ? "warning" : "dim", `${info}${verdict} · ${detailKeys.join(" · ")}`)),
		].slice(0, Math.max(1, height - footer.length));
		const maxDock = Math.max(0, height - 3 - header.length - footer.length);
		const dockHeight = Math.min(maxDock, stats ? Math.max(Math.min(4, maxDock), dockHeightPref) : 2);
		lastDockHeight = dockHeight;
		const dock = [renderSplitDivider(width, theme, { label: "Context", active: context, dragging: !!drag })];
		const usage = stats ? dashboard(stats, Math.max(1, width - 1), theme, selectedCategoryId) : undefined;
		categoryRows = usage?.rows ?? new Map();
		categoryIds = usage?.categories ?? [];
		selectedCategoryId = usage?.selectedId;
		const dockContent = usage?.lines ?? [" Context data unavailable"];
		const dockRoom = Math.max(0, dockHeight - 1);
		dockScroll = Math.min(dockScroll, Math.max(0, dockContent.length - dockRoom));
		dock.push(...dockContent.slice(dockScroll, dockScroll + dockRoom).map(fit));
		while (dock.length < dockHeight) dock.push("");
		const room = Math.max(0, height - header.length - footer.length - (dockHeight ? dock.length : 0));
		transcriptStart = header.length;
		transcriptRoom = room;
		const entries = room ? owner?.details(a.alias) : undefined;
		const transcriptBody = room ? transcript.rows(entries, a, Math.max(1, width - 3)) : [];
		const injected = stats?.contextTokens;
		const prefix: (typeof transcriptBody)[number][] = [];
		// Live tasks already own an expandable dispatch card. Older history only has public metadata.
		if (room && injected !== undefined && !entries?.some((row) => row.forkCard)) {
			const label = theme.fg("dim", `Agent context · ${a.role} · ${a.contextMode} · ~${injected} tokens`);
			prefix.push({ line: `${theme.fg("success", "●")} ${label}` });
			if (expandedContext.has(a.alias)) {
				// Only use published dispatch fields and already visible parent-side task text.
				const task = entries
					?.find((row) => row.speaker === "user" && row.text.startsWith("Task · "))
					?.text.slice("Task · ".length);
				const lines = task
					? workerPromptHeader(
							{
								role: a.role,
								taskMode: a.taskMode,
								contextMode: a.contextMode,
								systemPrompt: rolePrompt(a.role),
							},
							task.length,
						).split("\n")
					: [
							"[PhysGo subagent task]",
							`Role: ${a.role} (leaf).`,
							`Context mode: ${a.contextMode}.`,
							`Task mode: ${a.taskMode}.`,
						];
				if (a.contextMode !== "clean") lines.push("Dispatch details unavailable in saved history.");
				if (a.label) lines.push(`Task: ${safe(a.label)}`);
				if (a.dispatchPayloadTokens !== undefined)
					lines.push(`Dispatch payload: ~${a.dispatchPayloadTokens} tokens.`);

				for (const text of lines)
					for (const line of wrapTextWithAnsi(text, Math.max(1, width - 3))) prefix.push({ line: `  ${line}` });
			}
			prefix.push({ line: "" });
		}
		const rows = prefix.length ? [...prefix, ...transcriptBody] : transcriptBody;
		// An expansion on the last visible lines would otherwise disappear beneath the dock.
		const fold = pendingFold;
		pendingFold = undefined;
		if (fold !== undefined) {
			const index = rows.findIndex((row) => row.toolId === fold);
			if (index >= 0 && (index < offset || index >= offset + room - 4)) offset = index;
		}
		if (room) offset = Math.min(offset, Math.max(0, rows.length - room));
		const end = Math.min(rows.length, offset + room);
		toolRows.clear();
		dockRows.clear();
		const start = Math.max(0, end - room);
		contextHeaderRow = prefix.length && start === 0 ? header.length : -1;
		const body = rows.slice(start, end).map((row, i) => {
			if (start + i < prefix.length) return fit(row.line);
			if (row.toolId !== undefined) toolRows.set(i + header.length, row.toolId);
			return transcript.paint(row, width - 1);
		});
		while (body.length < room) body.push("");
		dividerRow = dockHeight ? room + footer.length + header.length : -1;
		dockStart = dividerRow + 1;
		for (const [row, id] of categoryRows) {
			const screenRow = dockStart + row - dockScroll;
			if (screenRow >= dockStart && screenRow < dockStart + dockRoom) dockRows.set(screenRow, id);
		}
		const contentWidth = width - 1;
		lastTranscriptScrollbar = scrollbarGeometry(
			"transcript",
			header.length,
			room,
			rows.length,
			room,
			Math.max(0, end - room),
		);
		lastDockScrollbar = scrollbarGeometry("dock", dockStart, dockRoom, dockContent.length, dockRoom, dockScroll);
		lastJumpButton = undefined;
		if (end < rows.length && room > 0 && contentWidth >= 3 && theme.bg) {
			const label = truncateToWidth(" ↓ Latest ", Math.max(1, contentWidth - 2), "…");
			const span = visibleWidth(label);
			const col = Math.max(1, Math.floor((contentWidth - span) / 2));
			const button = theme.bg("selectedBg", theme.fg("text", label));
			if (room > 1 && visibleWidth(body[room - 1]!.trimEnd()) > col) {
				body[room - 1] = "";
				toolRows.delete(header.length + room - 1);
			}
			body[room - 1] = compositeTuiLine(body[room - 1], button, col, span, contentWidth);
			lastJumpButton = { row: header.length + room - 1, col, width: span };
		}
		const output = [...header, ...body, ...footer.map(fit), ...(dockHeight ? dock : [])].slice(0, height);
		if (width > 1)
			for (const spec of [lastTranscriptScrollbar, lastDockScrollbar]) {
				if (!spec) continue;
				for (let i = spec.top; i < spec.top + spec.height; i++)
					output[i] = withScrollbar(output[i] ?? "", width, scrollbarCell(theme, spec, i));
			}
		return output;
	}
	function detailMouse(event: TuiMouseEvent) {
		if (event.type === "move") {
			const hoverX = typeof event.x === "number" ? event.x : event.screenX;
			const nextHover = scrollbarSpecAt(hoverX, event.y)?.kind;
			if (nextHover !== scrollbarHover) {
				scrollbarHover = nextHover;
				return { handled: true, render: true };
			}
			return undefined;
		}
		if (event.type === "press" && event.button === "left") {
			const pressX = typeof event.x === "number" ? event.x : event.screenX;
			const scrollbar = scrollbarSpecAt(pressX, event.y);
			if (scrollbar) {
				focusDetail?.();
				context = scrollbar.kind === "dock";
				explicitTranscript = !context;
				if (!scrollbar.maxScroll) return { handled: true, render: true };
				const row = event.y;
				const onThumb = row >= scrollbar.thumbTop && row < scrollbar.thumbTop + scrollbar.thumbHeight;
				const grabOffset = onThumb ? row - scrollbar.thumbTop : Math.floor(scrollbar.thumbHeight / 2);
				const thumbOffset = clamp(row - scrollbar.top - grabOffset, 0, scrollbar.maxThumbTop);
				const scrollTop =
					scrollbar.maxThumbTop === 0 ? 0 : (thumbOffset / scrollbar.maxThumbTop) * scrollbar.maxScroll;
				setScrollbarScroll(scrollbar.kind, scrollTop, scrollbar.maxScroll);
				scrollbarDrag = { kind: scrollbar.kind, startScreenY: event.screenY, startThumbOffset: thumbOffset };
				return { handled: true, capture: true, render: true };
			}
			scrollbarDrag = undefined;
		}
		if (event.type === "click" && event.button === "left") {
			draftParked = false;
			const x = event.x ?? event.screenX;
			if (event.y === dividerRow) return { handled: true };
			focusDetail?.();
			if (event.y >= transcriptStart && event.y < transcriptStart + transcriptRoom) {
				explicitTranscript = true;
				context = false;
			} else if (dividerRow >= 0 && event.y >= dockStart) context = true;
			if (x >= lastWidth - 1) return { handled: true, render: true };
			if (
				lastJumpButton &&
				event.y === lastJumpButton.row &&
				x >= lastJumpButton.col &&
				x < lastJumpButton.col + lastJumpButton.width
			) {
				offset = Number.MAX_SAFE_INTEGER;
				context = false;
				return { handled: true, render: true };
			}
		}
		if ((event.type === "drag" || event.type === "release") && scrollbarDrag) {
			const drag = scrollbarDrag;
			if (event.type === "drag") {
				const spec = drag.kind === "transcript" ? lastTranscriptScrollbar : lastDockScrollbar;
				if (spec) {
					const pointerY = typeof event.screenY === "number" ? event.screenY : event.y;
					const thumbOffset = clamp(drag.startThumbOffset + (pointerY - drag.startScreenY), 0, spec.maxThumbTop);
					const scrollTop = spec.maxThumbTop === 0 ? 0 : (thumbOffset / spec.maxThumbTop) * spec.maxScroll;
					setScrollbarScroll(drag.kind, scrollTop, spec.maxScroll);
				}
			} else {
				scrollbarDrag = undefined;
			}
			return { handled: true, render: true };
		}

		if (event.type === "press" && event.button === "left" && event.y === dividerRow) {
			drag = { startY: event.screenY, height: lastDockHeight, moved: false };
			return { handled: true, capture: true, render: false };
		}
		if (drag && (event.type === "drag" || event.type === "release")) {
			if (event.screenY !== drag.startY) drag.moved = true;
			if (event.type === "release" && !drag.moved) {
				drag = undefined;
				context = true;
				return { handled: true, render: true };
			}
			dockHeightPref = Math.max(
				4,
				Math.min(201, Math.max(4, lastHeight - 6), drag.height + drag.startY - event.screenY),
			);
			if (event.type === "release") {
				drag = undefined;
				if (owner === panel() && owner?.setContextDockHeight?.(dockHeightPref - 1) === false)
					notify?.("Context dock height could not be saved.");
			}
			return { handled: true, render: true };
		}
		if (event.type === "click" && event.button === "left") {
			toggle(event.y);
			return { handled: true, render: true };
		}
		if (event.type === "wheel") {
			if (dividerRow >= 0 && event.y >= dividerRow) {
				context = true;
				dockScroll = Math.max(0, dockScroll + (event.wheelDelta ?? 0));
			} else {
				context = false;
				scroll(event.wheelDelta ?? 0);
			}
			return { handled: true, render: true };
		}
	}
	function card(a: SubagentAgentInfo) {
		const stats = owner?.usage(a.alias);
		const contextPercent = stats && stats.tokens !== null ? (stats.tokens / stats.window) * 100 : null;
		return {
			...a,
			label: safe(a.label ?? a.role) + (a.stopped ? " · stopped" : ""),
			route: { provider: safe(a.route.provider), model: safe(a.route.model), thinking: safe(a.route.thinking) },
			contextPercent,
			cachePercent: stats?.cachePercent,
			contextWarn: stats?.contextWarn ?? (contextPercent !== null && contextPercent >= 65),
			elapsedMs: a.status === "running" ? Date.now() - a.createdAt : null,
			suspended: !!a.suspended,
		};
	}
	function renderStart(width: number, height: number) {
		const fit = (s: string) => truncateToWidth(s, width, "…");
		const snapshot = owner?.overview();
		const counter = snapshot ? ` ${snapshot.running}/${snapshot.limit}` : "";
		const lines: string[] = [];
		lines.push(fit(theme.fg("accent", theme.bold(" Start agent")) + theme.fg("dim", counter)));
		const roles = PANEL_START_ROLES.map((role, index) => {
			const label = `${index + 1} ${role}`;
			return index === startRoleIndex
				? theme.fg("accent", theme.bold(`▸ ${label}`))
				: theme.fg("muted", `  ${label}`);
		});
		lines.push(fit(` Role: ${roles.join(" ")}`));
		startInput.focused = true;
		lines.push(startInput.render(width)[0] ?? "");
		if (startPending) lines.push(fit(theme.fg("warning", " Starting…")));
		if (startError) lines.push(fit(theme.fg("error", ` ! ${safe(startError)}`)));
		lines.push(fit(theme.fg("dim", " ↑↓/Tab Role · 1-3 Select · Enter Start · Esc Cancel")));
		return lines.slice(0, Math.max(1, height));
	}
	const section: SidebarSectionDefinition = {
		id: "subagents",
		panelId: "subagents",
		render({ width, height, focused }) {
			const snapshot = overview();
			hits.clear();
			if (!open && starting) return renderStart(width, height);
			if (open && !split()) return detail(width, height);
			if (!snapshot) return [truncateToWidth(theme.fg("dim", " Subagents unavailable"), width)];
			const { lines, hitMap } = renderSubagentsOverview(
				{ running: snapshot.running, limit: snapshot.limit, agents: snapshot.agents.map(card) },
				width,
				theme,
				{ selectedAlias: !open && focused ? selected : undefined, rail: true },
			);
			hits = hitMap;
			if (canStart() && !open && lines.length) {
				lines[0] = truncateToWidth(`${lines[0]}${theme.fg("dim", " · n Start")}`, width, "…");
			}
			return lines;
		},
		handlePreviewClick({ row }) {
			return !split() && dockRows.has(row) && toggle(row);
		},
		handleClick({ row }) {
			if (open && !split()) return toggle(row);
			const alias = hits.get(row);
			if (!alias) return false;
			return show(alias);
		},
		revealLine() {
			const line = reveal;
			reveal = undefined;
			return line;
		},
		handleMouse(event: TuiMouseEvent, { row }) {
			if (!split() && open) return detailMouse({ ...event, y: row });
		},
		footerHint() {
			if (starting) return "↑↓/Tab Role · Enter Start · Esc Cancel";
			// A split detail already displays its controls above the transcript.
			if (open && split() && !editing) return "";
			if (editing) return composeMode === "inject" ? "Enter Inject · Esc Back" : "Enter Send · Esc Back";
			if (!open) return " ← Switch →";
			const a = current();
			const actions: string[] = [];
			if (canSend() && (a?.status === "running" || a?.status === "idle" || a?.suspended)) actions.push("m Message");
			if (canSend()) actions.push("i Inject");
			if (canStop() && !a?.stopped) actions.push("s Stop");
			if (a?.status === "running") actions.push("Alt+X Interrupt");
			return `Tab Context · Enter Open · Esc Back${actions.length ? ` · ${actions.join(" · ")}` : ""}`;
		},
		handleInput(data, { height }) {
			if (starting) return handleStartInput(data);
			const list = agents();
			if (!open && matchesKey(data, "n") && canStart()) return beginStart();
			const a = list.find((v) => v.alias === selected);
			if (!a) return false;
			if (matchesKey(data, "escape")) {
				if (editing) editing = false;
				else if (open) reset();
				else return false;
				return true;
			}
			if (editing && draftParked) {
				if (matchesKey(data, "m")) draftParked = false;
				return true;
			}
			if (editing) return pending.has(a.alias) || composer.input(data);
			if (open && matchesAppAction(data, "app.tools.expand", "ctrl+o")) {
				context = false;
				// Ctrl+O changes the fold state, not the arrow-key category navigation.
				explicitTranscript = false;
				owner?.toggleTools(a.alias);
				if (
					owner?.usage(a.alias)?.contextTokens !== undefined &&
					!owner.details(a.alias).some((row) => row.forkCard)
				) {
					// After individual clicks, Ctrl+O follows the actual state of the global folds.
					const folds = owner
						.details(a.alias)
						.flatMap((row) =>
							row.toolCard
								? [row.toolCard.open]
								: row.returnCard
									? [row.returnCard.open]
									: row.thinkingCard
										? [row.thinkingCard.process.open]
										: [],
						);
					if (!folds.length) toggleContextCard(a.alias);
					else if (folds.some(Boolean)) expandedContext.add(a.alias);
					else expandedContext.delete(a.alias);
				}
				return true;
			}
			if (open && matchesKey(data, "d") && [...categoryRows.values()].includes(DETAILS)) {
				inspect?.(a.alias, DETAILS);
				return true;
			}
			if (open && matchesKey(data, "enter")) {
				context = true;
				inspect?.(a.alias, selectedCategoryId ?? categoryIds[category]?.id);
				return true;
			}
			if (open && matchesKey(data, "tab")) {
				context = !context;
				explicitTranscript = !context;
				return true;
			}
			if (open && matchesKey(data, "m") && (a.status === "running" || a.status === "idle" || a.suspended)) {
				context = false;
				draftParked = false;
				composeMode = "followup";
				editing = true;
				offset = 0;
				return true;
			}
			if (open && matchesKey(data, "i") && canSend()) {
				context = false;
				draftParked = false;
				composeMode = "inject";
				editing = true;
				offset = 0;
				return true;
			}
			if (open && matchesKey(data, "s") && canStop()) {
				void stopCurrent();
				return true;
			}
			if (open && matchesKey(data, "alt+x") && a.status === "running") {
				void deliver("", "interrupt");
				return true;
			}
			if (!open && matchesKey(data, "enter")) return show(a.alias);
			const top = matchesAppAction(data, "tui.altScreen.top", "ctrl+home");
			const bottom = matchesAppAction(data, "tui.altScreen.bottom", "ctrl+end");
			if (open && (top || bottom)) {
				const target = bottom ? Number.MAX_SAFE_INTEGER : 0;
				if (context) dockScroll = target;
				else offset = target;
				return true;
			}
			const home = matchesKey(data, "home");
			const end = matchesKey(data, "end");
			if (open && end && !context && !explicitTranscript && !categoryIds.length) return true;
			const page = open
				? Math.max(1, Math.floor((context ? lastDockHeight - 1 : transcriptRoom) * 0.8))
				: Math.max(1, height - 2);
			const delta =
				matchesKey(data, "up") || matchesKey(data, "k")
					? -1
					: matchesKey(data, "down") || matchesKey(data, "j")
						? 1
						: matchesKey(data, "pageUp")
							? -page
							: matchesKey(data, "pageDown")
								? page
								: home || top
									? -Number.MAX_SAFE_INTEGER
									: end || bottom
										? Number.MAX_SAFE_INTEGER
										: 0;
			if (!delta) return false;
			if (
				open &&
				(context || (categoryIds.length && !explicitTranscript && (home || end || Math.abs(delta) === 1)))
			) {
				context = true;
				if (!categoryIds.length || matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
					dockScroll = Math.max(0, dockScroll + delta);
				} else if (categoryIds.length) {
					const currentIndex = categoryIds.findIndex((c) => c.id === selectedCategoryId);
					category = Math.max(0, Math.min(categoryIds.length - 1, Math.max(0, currentIndex) + delta));
					selectedCategoryId = categoryIds[category]?.id;
					const selectedRow = [...categoryRows].find(([, id]) => id === selectedCategoryId)?.[0];
					if (selectedRow !== undefined) {
						const room = Math.max(1, lastDockHeight - 1);
						if (selectedRow < dockScroll) dockScroll = selectedRow;
						else if (selectedRow >= dockScroll + room) dockScroll = selectedRow - room + 1;
					}
				}
			} else if (open) scroll(delta);
			else {
				const i = list.indexOf(a);
				const step = Math.abs(delta) > 1 ? Math.trunc(delta / 5) || Math.sign(delta) : delta;
				selected = list[Math.min(list.length - 1, Math.max(0, i + step))].alias;
				reveal = 2 + 5 * list.findIndex((v) => v.alias === selected) + (delta > 0 ? 3 : 0);
			}
			return true;
		},
	};
	return {
		section,
		reset,
		parkDraft() {
			if (editing) draftParked = true;
		},
		detailAlias: () => (open ? selected : undefined),
		editing: () => editing,
		starting: () => starting,
		hasDraft: () => (editing && !composer.empty()) || (starting && startInput.getValue().length > 0),
		visible() {
			return open && !!current();
		},
		detail: {
			getSelectionRegions() {
				const width = Math.max(1, lastWidth - 1);
				const regions = [
					{ x: 0, y: transcriptStart, width, height: transcriptRoom },
					{ x: 0, y: dockStart, width, height: lastDockHeight - 1 },
				];
				return regions.filter((r) => r.y >= 0 && r.height > 0);
			},
			invalidate() {},
			render(width: number) {
				return detail(width, tui.terminal.rows);
			},
			handleMouse(event: TuiMouseEvent) {
				return detailMouse(event);
			},
		},
	};
}
