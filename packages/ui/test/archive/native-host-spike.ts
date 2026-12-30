/**
 * WP2.0 native UI host spike (not a production shell yet).
 *
 * Proves that a native host can be composed from packages/tui primitives,
 * the native dialog broker, a native editor/autocomplete/session picker and
 * sidebar/theme/resize handling WITHOUT loading the Pi extension host,
 * ExtensionRunner, ctx.ui, SettingsList, layoutRoot or Pi Web cards.
 *
 * Fail-closed rules are delegated to dialog-contract/dialog-broker: approval
 * and confirm dialogs ignore pointer input, confirm-key guards reject the
 * opening/repeated key, and modal competition is priority-ordered.
 */

import {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	type Component,
	Editor,
	type EditorTheme,
	isKeyRelease,
	isKeyRepeat,
	parseKey,
	type SelectItem,
	SelectList,
	type SelectListTheme,
	type Terminal,
	TuiAltScreen,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type {
	DialogRequest as ContractDialogRequest,
	DialogResult as ContractDialogResult,
	DecisionPort,
	NotificationPort,
	QuestionPort,
	ToolApprovalPort,
	ToolApprovalRequest,
	ToolApprovalResult,
} from "@physgo/contracts";
import { createDialogBroker, type DialogBroker, type DialogBrokerSnapshot } from "../../src/dialog-broker.ts";
import {
	createConfirmKeyGuard,
	type DialogAction,
	type DialogKind,
	type DialogRequest,
	type DialogResult,
	isDialogKind,
	isPointerInert,
	pointerPolicy,
	requiresSingleUse,
} from "../../src/dialog-contract.ts";

import type {
	NativeSpikeDialogInput,
	NativeSpikeDialogRejection,
	NativeSpikeHost,
	NativeSpikeMockFeature,
	NativeSpikeSession,
	NativeSpikeTheme,
	NativeSpikeThemeName,
} from "./native-host-contract.ts";

export type {
	NativeSpikeDialogHandle,
	NativeSpikeDialogInput,
	NativeSpikeDialogRejection,
	NativeSpikeHost,
	NativeSpikeKeyEvent,
	NativeSpikeMockFeature,
	NativeSpikePointerEvent,
	NativeSpikePointerResult,
	NativeSpikeSession,
	NativeSpikeTheme,
	NativeSpikeThemeName,
} from "./native-host-contract.ts";

function makeTheme(name: NativeSpikeThemeName, code: string | null): NativeSpikeTheme {
	const paint = (text: string): string => (code === null ? text : `${code}${text}\x1b[39m`);
	return Object.freeze({
		name,
		accent: paint,
		dim: (text: string) => (code === null ? text : `\x1b[90m${text}\x1b[39m`),
		warning: (text: string) => (code === null ? text : `\x1b[33m${text}\x1b[39m`),
		danger: (text: string) => (code === null ? text : `\x1b[31m${text}\x1b[39m`),
		border: (text: string) => (code === null ? text : `\x1b[90m${text}\x1b[39m`),
	});
}

const NATIVE_THEMES: Readonly<Record<NativeSpikeThemeName, NativeSpikeTheme>> = Object.freeze({
	dark: makeTheme("dark", "\x1b[36m"),
	light: makeTheme("light", "\x1b[34m"),
	"no-color": makeTheme("no-color", null),
});

function isPositiveInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function padToWidth(line: string, width: number): string {
	const truncated = truncateToWidth(line, width, "");
	const missing = Math.max(0, width - visibleWidth(truncated));
	return truncated + " ".repeat(missing);
}

function wrapLines(text: string, width: number): string[] {
	const safeWidth = Math.max(1, width);
	const result: string[] = [];
	for (const rawLine of text.split(/\r?\n/)) {
		let remaining = rawLine;
		if (remaining.length === 0) {
			result.push("");
			continue;
		}
		while (remaining.length > 0) {
			const line = truncateToWidth(remaining, safeWidth, "");
			if (line.length === 0) {
				result.push(truncateToWidth(remaining, safeWidth, "…"));
				break;
			}
			result.push(line);
			remaining = remaining.slice(line.length);
		}
	}
	return result;
}

function themeSelectList(theme: NativeSpikeTheme): SelectListTheme {
	return {
		selectedPrefix: (text) => theme.accent(text),
		selectedText: (text) => theme.accent(text),
		description: (text) => theme.dim(text),
		scrollInfo: (text) => theme.dim(text),
		noMatch: (text) => theme.dim(text),
	};
}

export function createNativeUiHostSpike(options: {
	readonly terminal: Terminal;
	readonly cwd?: string;
	readonly sessionId?: string;
	readonly sessions?: readonly NativeSpikeSession[];
	readonly theme?: NativeSpikeThemeName;
	readonly now?: () => number;
}): NativeSpikeHost {
	if (options === null || typeof options !== "object" || options.terminal === undefined) {
		throw new TypeError("createNativeUiHostSpike: terminal is required");
	}
	const terminal = options.terminal;
	if (!isPositiveInt(terminal.columns) || !isPositiveInt(terminal.rows)) {
		throw new RangeError("createNativeUiHostSpike: terminal dimensions must be positive integers");
	}
	const clock = options.now ?? (() => Date.now());
	const cwd = options.cwd ?? process.cwd();
	const sessionId = options.sessionId ?? "spike-session";
	const tui = new TuiAltScreen(terminal);
	let themeName: NativeSpikeThemeName = options.theme ?? "dark";
	const currentTheme = (): NativeSpikeTheme => NATIVE_THEMES[themeName];
	const broker = createDialogBroker({ now: clock, sessionId, maxQueue: 16 });
	const guard = createConfirmKeyGuard({ now: clock });
	const pending = new Map<string, { resolve: (result: DialogResult) => void }>();
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	let started = false;
	let disposed = false;
	let cols = terminal.columns;
	let rows = terminal.rows;
	let sidebarOpen = true;
	let sessions: NativeSpikeSession[] = [...(options.sessions ?? [])];
	let sessionPicker: SelectList | null = null;
	let sessionPickerQuery = "";
	let mockRuns = 0;
	let lastMockTitle: string | null = null;
	let transcript: string[] = [];
	let dialogIndex = 0;
	let dialogSelection = 0;
	let lastActiveRequestId: string | null = null;
	let rootAdded = false;

	const editorTheme: EditorTheme = {
		borderColor: (text) => currentTheme().border(text),
		selectList: {
			selectedPrefix: (text) => currentTheme().accent(text),
			selectedText: (text) => currentTheme().accent(text),
			description: (text) => currentTheme().dim(text),
			scrollInfo: (text) => currentTheme().dim(text),
			noMatch: (text) => currentTheme().dim(text),
		},
		textColor: (text) => text,
	};
	const editor = new Editor(tui, editorTheme);
	const modalInput: Component = {
		wantsKeyRelease: true,
		capturesViewportInput: true,
		render: () => [],
		invalidate: () => {},
		handleInput(data: string) {
			handleModalInput(data);
		},
	};

	const autocomplete: AutocompleteProvider = {
		triggerCharacters: ["/"],
		async getSuggestions(lines, cursorLine, cursorCol): Promise<AutocompleteSuggestions | null> {
			const line = lines[cursorLine] ?? "";
			const beforeCursor = line.slice(0, cursorCol);
			const match = /(^|\s)(\/[a-zA-Z0-9_-]*)$/.exec(beforeCursor);
			if (!match) return null;
			const prefix = match[2] ?? "";
			const commands: readonly AutocompleteItem[] = [
				{ value: "/new", label: "/new", description: "Start a new session" },
				{ value: "/resume", label: "/resume", description: "Resume an existing session" },
				{ value: "/compact", label: "/compact", description: "Compact the current session" },
			];
			const items = commands.filter((item) => item.value.startsWith(prefix));
			return items.length > 0 ? { items, prefix } : null;
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			const line = lines[cursorLine] ?? "";
			const start = cursorCol - prefix.length;
			const replaced = `${line.slice(0, Math.max(0, start))}${item.value}${line.slice(cursorCol)}`;
			const next = [...lines];
			next[cursorLine] = replaced;
			return { lines: next, cursorLine, cursorCol: Math.max(0, start) + item.value.length };
		},
	};
	editor.setAutocompleteProvider(autocomplete);

	function activeSnapshot(): DialogBrokerSnapshot {
		return broker.getSnapshot();
	}

	function activeRequest(): DialogRequest | null {
		return broker.getSnapshot().active;
	}

	function clearRequestTimer(requestId: string): void {
		const timer = timers.get(requestId);
		if (timer === undefined) return;
		clearTimeout(timer);
		timers.delete(requestId);
	}

	function resolvePending(requestId: string, result: DialogResult): void {
		clearRequestTimer(requestId);
		const waiter = pending.get(requestId);
		if (waiter === undefined) return;
		pending.delete(requestId);
		waiter.resolve(result);
	}

	function scheduleExpiry(request: DialogRequest): void {
		if (request.expiresAt === undefined) return;
		const expiresAt = request.expiresAt;
		const delay = Math.max(0, expiresAt - clock());
		const timer = setTimeout(() => {
			timers.delete(request.requestId);
			if (disposed) return;
			expireOverdueInternal(Math.max(clock(), expiresAt));
		}, delay);
		timers.set(request.requestId, timer);
	}

	function settlePendingTimedOut(results: readonly DialogResult[]): void {
		for (const result of results) resolvePending(result.requestId, result);
	}

	function expireOverdueInternal(nowArg?: number): readonly DialogResult[] {
		if (broker.getSnapshot().totalActive === 0) return [];
		const outcome = broker.expireOverdue(nowArg ?? clock());
		if (outcome.status === "none") return [];
		settlePendingTimedOut(outcome.results);
		armActive();
		return outcome.results;
	}

	function cancelDialogById(requestId: string, reason: string): DialogResult | null {
		const outcome = broker.cancel(requestId, reason);
		if (!outcome.ok) return null;
		settlePendingTimedOut(outcome.timedOutQueued);
		resolvePending(outcome.result.requestId, outcome.result);
		armActive();
		return outcome.result;
	}

	function currentDialogOptions(): readonly string[] {
		const active = activeRequest();
		if (active === null) return [];
		const payload = active.payload as { readonly options?: readonly string[] };
		return payload.options ?? [];
	}

	function clampDialogSelection(): void {
		const count = currentDialogOptions().length;
		if (count <= 0) {
			dialogSelection = 0;
			return;
		}
		dialogSelection = Math.max(0, Math.min(count - 1, dialogSelection));
	}

	function moveDialogSelection(delta: number): boolean {
		const count = currentDialogOptions().length;
		if (count <= 0 || !Number.isFinite(delta)) return false;
		clampDialogSelection();
		dialogSelection = (dialogSelection + Math.trunc(delta) + count) % count;
		if (started) tui.requestRender();
		return true;
	}

	function syncFocus(): void {
		const modalActive = activeRequest() !== null || sessionPicker !== null;
		tui.setFocus(modalActive ? modalInput : editor);
	}

	function armActive(): void {
		const active = activeRequest();
		if (active === null) {
			guard.disarm();
			lastActiveRequestId = null;
		} else {
			if (active.requestId !== lastActiveRequestId) {
				dialogSelection = 0;
				lastActiveRequestId = active.requestId;
			}
			guard.arm(active.requestId, clock());
		}
		clampDialogSelection();
		syncFocus();
		if (started) tui.requestRender();
	}

	function clearPendingDialogs(reason: string): void {
		let guardRounds = 0;
		while (broker.getSnapshot().totalActive > 0 && guardRounds < 1024) {
			guardRounds += 1;
			const outcome = broker.dismiss(undefined, reason);
			if (!outcome.ok) break;
			settlePendingTimedOut(outcome.timedOutQueued);
			resolvePending(outcome.result.requestId, outcome.result);
		}
		for (const requestId of [...pending.keys()]) {
			resolvePending(
				requestId,
				Object.freeze({
					requestId,
					action: "cancel",
					settledAt: clock(),
				}),
			);
		}
		for (const requestId of [...timers.keys()]) clearRequestTimer(requestId);
		guard.disarm();
		lastActiveRequestId = null;
		dialogSelection = 0;
	}

	function handleModalInput(data: string): { handled: boolean; settled?: boolean; reason?: string } {
		if (disposed) return { handled: false, reason: "disposed" };
		if (typeof data !== "string" || data.length === 0) {
			return { handled: false, reason: "invalid-input" };
		}
		const active = activeRequest();
		if (active === null) {
			if (sessionPicker !== null) {
				const keyId = parseKey(data);
				const isRelease = isKeyRelease(data);
				const isRepeat = isKeyRepeat(data);
				if (isRelease) return { handled: true };
				if (keyId === "escape" && !isRepeat) {
					host.cancelSessionPicker();
					return { handled: true };
				}
				if (keyId === "enter" && !isRepeat) {
					const selected = host.confirmSessionSelection();
					return { handled: selected !== null, settled: selected !== null };
				}
				if (keyId === "up") {
					host.moveSessionSelection(-1);
					return { handled: true };
				}
				if (keyId === "down") {
					host.moveSessionSelection(1);
					return { handled: true };
				}
			}
			return { handled: false, reason: "no-modal" };
		}
		const keyId = parseKey(data);
		const isRelease = isKeyRelease(data);
		const isRepeat = isKeyRepeat(data);
		if (keyId === "escape" && !isRelease && !isRepeat) {
			const outcome = cancelActiveInternal();
			return { handled: outcome.ok, settled: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.code }) };
		}
		const selectable = active.kind === "question" || active.kind === "picker" || active.kind === "settings";
		if (selectable) {
			if (!isRelease) {
				if (keyId === "up") {
					moveDialogSelection(-1);
					return { handled: true };
				}
				if (keyId === "down") {
					moveDialogSelection(1);
					return { handled: true };
				}
				if (keyId !== undefined && /^[1-9]$/.test(keyId)) {
					const index = Number(keyId) - 1;
					if (index < currentDialogOptions().length) {
						dialogSelection = index;
						if (started) tui.requestRender();
						return { handled: true };
					}
				}
			}
			if (keyId === "enter" && !isRelease && !isRepeat) {
				const options = currentDialogOptions();
				if (options.length === 0) return { handled: false, reason: "no-options" };
				clampDialogSelection();
				const option = options[dialogSelection];
				if (option === undefined) return { handled: false, reason: "no-selection" };
				const outcome = settleActiveInternal("choose", option);
				return { handled: outcome.ok, settled: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.code }) };
			}
			return { handled: false, reason: "unhandled-key" };
		}
		if (active.kind === "approval" || active.kind === "confirm") {
			if (keyId === "enter") {
				const allowed = guard.check(active.requestId, {
					keyId: "Enter",
					isRepeat,
					isRelease,
					now: clock(),
				});
				if (!allowed) return { handled: false, reason: "confirm-key-guard" };
				const action: DialogAction = active.kind === "approval" ? "approve" : "confirm";
				const outcome = settleActiveInternal(action);
				return { handled: outcome.ok, settled: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.code }) };
			}
			if (active.kind === "approval" && keyId === "d" && !isRelease && !isRepeat) {
				const outcome = settleActiveInternal("deny");
				return { handled: outcome.ok, settled: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.code }) };
			}
			return { handled: false, reason: "unhandled-key" };
		}
		return { handled: false, reason: "unhandled-key" };
	}

	function buildDialogRequest(input: NativeSpikeDialogInput): DialogRequest {
		dialogIndex += 1;
		const createdAt = clock();
		const request: {
			requestId: string;
			kind: DialogKind;
			sessionId: string;
			createdAt: number;
			expiresAt?: number;
			singleUse: boolean;
			payload: unknown;
		} = {
			requestId: `spike-dialog-${dialogIndex}`,
			kind: input.kind,
			sessionId,
			createdAt,
			singleUse: requiresSingleUse(input.kind),
			payload: Object.freeze({
				title: input.title,
				body: input.body,
				options: Object.freeze([...(input.options ?? [])]),
			}),
		};
		if (input.expiresAt !== undefined) request.expiresAt = input.expiresAt;
		return request;
	}

	function rejectUnavailable(): NativeSpikeDialogRejection {
		return {
			ok: false,
			code: "disposed",
			reason: "Native UI spike has been disposed; dialog request refused fail-closed.",
		};
	}

	function renderDialogLines(width: number): string[] {
		const active = activeRequest();
		if (active === null) return [];
		const snapshot = activeSnapshot();
		const payload = active.payload as {
			readonly title?: string;
			readonly body?: string;
			readonly options?: readonly string[];
		};
		const theme = currentTheme();
		const lines: string[] = [];
		const title = `${payload.title ?? active.kind} (${snapshot.position}/${snapshot.totalActive})`;
		lines.push(theme.warning(truncateToWidth(`◆ ${title}`, width, "…")));
		if (payload.body !== undefined && payload.body.length > 0) {
			for (const line of wrapLines(payload.body, Math.max(1, width - 2))) {
				lines.push(` ${truncateToWidth(line, Math.max(1, width - 2), "…")}`);
			}
		}
		const selectable = active.kind === "question" || active.kind === "picker" || active.kind === "settings";
		const options = payload.options ?? [];
		clampDialogSelection();
		for (const [index, option] of options.entries()) {
			const selected = selectable && index === dialogSelection;
			const line = selected ? ` ❯ ${index + 1}. ${option}` : ` ${index + 1}. ${option}`;
			lines.push(selected ? theme.accent(truncateToWidth(line, width, "…")) : truncateToWidth(line, width, "…"));
		}
		if (active.kind === "approval" || active.kind === "confirm") {
			lines.push(theme.dim(truncateToWidth(" Enter confirm · Esc cancel (mouse inert)", width, "…")));
		} else if (active.kind === "question") {
			lines.push(
				theme.dim(
					truncateToWidth(" ↑↓ / 1-9 select · Enter submit · Esc cancel (mouse never submits)", width, "…"),
				),
			);
		} else {
			lines.push(
				theme.dim(truncateToWidth(" ↑↓ select · Enter choose · Esc cancel (mouse never submits)", width, "…")),
			);
		}
		return lines;
	}

	function sidebarLines(width: number): string[] {
		const theme = currentTheme();
		const lines = [
			theme.accent(truncateToWidth("PhysGo", width, "…")),
			theme.dim(truncateToWidth(cwd, width, "…")),
			truncateToWidth(`session ${sessionId}`, width, "…"),
			truncateToWidth(`sessions ${sessions.length}`, width, "…"),
			theme.dim(truncateToWidth(`runs ${mockRuns}`, width, "…")),
		];
		if (lastMockTitle !== null) {
			lines.push(theme.warning(truncateToWidth(`last ${lastMockTitle}`, width, "…")));
		}
		return lines;
	}

	function pickerLines(width: number): string[] {
		if (sessionPicker === null) return [];
		const theme = currentTheme();
		return [
			theme.accent(truncateToWidth(`Sessions${sessionPickerQuery ? `: ${sessionPickerQuery}` : ""}`, width, "…")),
			...sessionPicker.render(width),
			theme.dim(truncateToWidth(" ↑↓ select · Enter open · Esc close", width, "…")),
		];
	}

	function render(widthArg?: number): string[] {
		expireOverdueInternal();
		const width = Math.max(1, widthArg ?? cols);
		const height = Math.max(1, rows);
		const active = activeRequest();
		const theme = currentTheme();
		const mainLines: string[] = [];
		if (active !== null) {
			mainLines.push(...renderDialogLines(width));
		} else if (sessionPicker !== null) {
			mainLines.push(...pickerLines(width));
		} else {
			const expandedTranscript = transcript.flatMap((line) => line.split(/\r?\n/));
			for (const line of expandedTranscript.slice(-Math.max(1, height - 6))) {
				mainLines.push(truncateToWidth(line, width, "…"));
			}
			if (transcript.length > 0) mainLines.push("");
			mainLines.push(...editor.render(width));
			mainLines.push(
				theme.dim(truncateToWidth(" / commands · native editor (Esc cancels dialog/picker)", width, "…")),
			);
		}
		const preferSidebar = sidebarOpen && active === null && sessionPicker === null && width >= 48;
		if (preferSidebar) {
			const sidebarWidth = Math.min(24, Math.max(12, Math.floor(width / 3)));
			const mainWidth = Math.max(1, width - sidebarWidth - 3);
			const side = sidebarLines(sidebarWidth);
			const main = mainLines.map((line) => truncateToWidth(line, mainWidth, "…"));
			const rowCount = Math.min(height, Math.max(side.length, main.length));
			const merged: string[] = [];
			for (let index = 0; index < rowCount; index += 1) {
				const left = padToWidth(side[index] ?? "", sidebarWidth);
				const right = padToWidth(main[index] ?? "", mainWidth);
				merged.push(truncateToWidth(`${left} │ ${right}`, width, ""));
			}
			return merged;
		}
		return mainLines.slice(0, height).map((line) => truncateToWidth(line, width, ""));
	}

	function handleSettleOutcome(outcome: ReturnType<DialogBroker["settle"]>): void {
		if (!outcome.ok) return;
		settlePendingTimedOut(outcome.timedOutQueued);
		resolvePending(outcome.result.requestId, outcome.result);
		armActive();
	}

	function settleActiveInternal(
		action: DialogAction,
		optionId?: string,
		text?: string,
	): ReturnType<DialogBroker["settle"]> | { ok: false; status: "rejected"; code: string; reason: string } {
		const active = activeRequest();
		if (active === null) {
			return { ok: false, status: "rejected", code: "no-active", reason: "No active dialog to settle." };
		}
		const resultInput: {
			requestId: string;
			action: DialogAction;
			settledAt: number;
			optionId?: string;
			text?: string;
		} = {
			requestId: active.requestId,
			action,
			settledAt: clock(),
		};
		if (optionId !== undefined) resultInput.optionId = optionId;
		if (text !== undefined) resultInput.text = text;
		const outcome = broker.settle(resultInput);
		handleSettleOutcome(outcome);
		return outcome;
	}

	function cancelActiveInternal():
		| ReturnType<DialogBroker["cancel"]>
		| { ok: false; status: "rejected"; code: string; reason: string } {
		const active = activeRequest();
		if (active === null) {
			return { ok: false, status: "rejected", code: "no-active", reason: "No active dialog to cancel." };
		}
		const outcome = broker.cancel(active.requestId, "cancelled by native host");
		if (outcome.ok) {
			settlePendingTimedOut(outcome.timedOutQueued);
			resolvePending(outcome.result.requestId, outcome.result);
			armActive();
		}
		return outcome;
	}

	function sessionMatches(session: NativeSpikeSession, query: string): boolean {
		const lower = query.toLowerCase();
		return session.id.toLowerCase().startsWith(lower) || session.title.toLowerCase().startsWith(lower);
	}

	function rebuildSessionPicker(): void {
		const items: SelectItem[] = sessions
			.filter((session) => sessionMatches(session, sessionPickerQuery))
			.map((session) => ({
				value: session.id,
				label: session.title,
				description: session.updatedAt ? `${session.id} · ${session.updatedAt}` : session.id,
			}));
		sessionPicker = new SelectList(items, Math.min(8, Math.max(1, rows - 4)), themeSelectList(currentTheme()));
	}

	const host = {
		editor,
		broker,
		terminal,
		autocomplete,
		get mockFeature(): NativeSpikeMockFeature {
			return Object.freeze({ runs: mockRuns, lastTitle: lastMockTitle });
		},
		get viewport() {
			return { cols, rows };
		},
		get theme() {
			return themeName;
		},
		setTheme(name) {
			if (!Object.hasOwn(NATIVE_THEMES, name)) throw new RangeError(`Unknown native spike theme: ${String(name)}`);
			themeName = name;
			editor.invalidate();
			if (started) tui.requestRender();
		},
		resize(nextCols, nextRows) {
			if (!isPositiveInt(nextCols) || !isPositiveInt(nextRows)) {
				throw new RangeError("resize requires positive integer columns and rows");
			}
			cols = nextCols;
			rows = nextRows;
			if (started) tui.requestRender();
		},
		setSidebarOpen(open) {
			sidebarOpen = open === true;
		},
		setSessions(nextSessions) {
			sessions = [...nextSessions];
			sessionPicker = null;
			sessionPickerQuery = "";
			syncFocus();
		},
		openSessionPicker(filter = "") {
			sessionPickerQuery = filter;
			rebuildSessionPicker();
			syncFocus();
			if (started) tui.requestRender();
		},
		setSessionFilter(filter) {
			sessionPickerQuery = filter;
			rebuildSessionPicker();
		},
		moveSessionSelection(delta) {
			if (sessionPicker === null || !Number.isFinite(delta)) return;
			const items = sessions.filter((session) => sessionMatches(session, sessionPickerQuery));
			if (items.length === 0) return;
			const current = sessionPicker.getSelectedItem();
			const currentIndex = Math.max(
				0,
				items.findIndex((session) => session.id === current?.value),
			);
			const nextIndex = Math.max(0, Math.min(items.length - 1, currentIndex + Math.trunc(delta)));
			sessionPicker.setSelectedIndex(nextIndex);
		},
		confirmSessionSelection() {
			if (sessionPicker === null) return null;
			const selected = sessionPicker.getSelectedItem();
			if (selected === null) return null;
			sessionPicker = null;
			sessionPickerQuery = "";
			syncFocus();
			if (started) tui.requestRender();
			return selected.value;
		},
		cancelSessionPicker() {
			if (sessionPicker === null) return;
			sessionPicker = null;
			sessionPickerQuery = "";
			syncFocus();
			if (started) tui.requestRender();
		},
		requestDialog(input) {
			if (disposed) return rejectUnavailable();
			if (input === null || typeof input !== "object" || Array.isArray(input)) {
				return { ok: false, code: "invalid-request", reason: "dialog input must be an object" };
			}
			if (!isDialogKind(input.kind)) {
				return { ok: false, code: "invalid-request", reason: "dialog kind is not supported" };
			}
			if (typeof input.title !== "string" || input.title.trim().length === 0 || input.title.length > 200) {
				return {
					ok: false,
					code: "invalid-request",
					reason: "dialog title must be a non-empty string (<=200 chars)",
				};
			}
			if (input.body !== undefined && (typeof input.body !== "string" || input.body.length > 20000)) {
				return { ok: false, code: "invalid-request", reason: "dialog body must be a string (<=20000 chars)" };
			}
			let normalizedOptions: readonly string[] | undefined;
			if (input.options !== undefined) {
				if (!Array.isArray(input.options) || input.options.length > 64) {
					return {
						ok: false,
						code: "invalid-request",
						reason: "dialog options must be an array of at most 64 strings",
					};
				}
				const options: string[] = [];
				for (const option of input.options) {
					if (typeof option !== "string" || option.trim().length === 0 || option.length > 200) {
						return {
							ok: false,
							code: "invalid-request",
							reason: "each dialog option must be a non-empty string (<=200 chars)",
						};
					}
					options.push(option);
				}
				normalizedOptions = options;
			}
			if (
				input.expiresAt !== undefined &&
				(typeof input.expiresAt !== "number" || !Number.isFinite(input.expiresAt) || input.expiresAt < 0)
			) {
				return { ok: false, code: "invalid-request", reason: "expiresAt must be a finite non-negative number" };
			}
			expireOverdueInternal();
			const request = buildDialogRequest({
				kind: input.kind,
				title: input.title,
				...(input.body !== undefined ? { body: input.body } : {}),
				...(normalizedOptions !== undefined ? { options: normalizedOptions } : {}),
				...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
			});
			const outcome = broker.submit(request);
			if (!outcome.ok) {
				const code =
					outcome.code === "expired" || outcome.code === "invalid-expires-at" ? "invalid-request" : outcome.code;
				return { ok: false, code, reason: outcome.reason };
			}
			let resolveResult: (result: DialogResult) => void = () => {};
			const result = new Promise<DialogResult>((resolve) => {
				resolveResult = resolve;
			});
			pending.set(request.requestId, { resolve: resolveResult });
			scheduleExpiry(request);
			armActive();
			if (started) tui.requestRender();
			return { ok: true, requestId: request.requestId, status: outcome.status, result };
		},
		expireDueDialogs(nowArg) {
			if (disposed) return [];
			return expireOverdueInternal(nowArg);
		},
		settleActive(action, optionId, text) {
			if (disposed) return { ok: false, status: "rejected", code: "disposed", reason: "native host disposed" };
			return settleActiveInternal(action, optionId, text);
		},
		cancelActive() {
			if (disposed) return { ok: false, status: "rejected", code: "disposed", reason: "native host disposed" };
			return cancelActiveInternal();
		},
		handleKey(event) {
			if (disposed) return { handled: false, reason: "disposed" };
			if (
				event === null ||
				typeof event !== "object" ||
				typeof event.keyId !== "string" ||
				typeof event.isRepeat !== "boolean" ||
				typeof event.isRelease !== "boolean" ||
				(event.now !== undefined && (typeof event.now !== "number" || !Number.isFinite(event.now) || event.now < 0))
			) {
				return { handled: false, reason: "invalid-key-event" };
			}
			if (event.keyId === "Escape") {
				if (activeRequest() !== null) {
					const outcome = cancelActiveInternal();
					return { handled: outcome.ok, settled: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.code }) };
				}
				if (sessionPicker !== null) {
					host.cancelSessionPicker();
					return { handled: true };
				}
				return { handled: false, reason: "no-modal" };
			}
			if (
				event.keyId === "ArrowUp" ||
				event.keyId === "up" ||
				event.keyId === "ArrowDown" ||
				event.keyId === "down"
			) {
				const delta = event.keyId === "ArrowUp" || event.keyId === "up" ? -1 : 1;
				const activeForMove = activeRequest();
				if (activeForMove === null) {
					if (sessionPicker !== null) {
						host.moveSessionSelection(delta);
						return { handled: true };
					}
					return { handled: false, reason: "no-modal" };
				}
				if (
					activeForMove.kind === "question" ||
					activeForMove.kind === "picker" ||
					activeForMove.kind === "settings"
				) {
					return { handled: moveDialogSelection(delta) };
				}
				return { handled: false, reason: "unhandled-key" };
			}
			if (event.keyId !== "Enter") return { handled: false, reason: "unhandled-key" };
			const active = activeRequest();
			if (active === null) {
				if (sessionPicker !== null) {
					const selected = host.confirmSessionSelection();
					return { handled: selected !== null, settled: selected !== null };
				}
				return { handled: false, reason: "no-modal" };
			}
			if (active.kind === "approval" || active.kind === "confirm") {
				const allowed = guard.check(active.requestId, {
					keyId: event.keyId,
					isRepeat: event.isRepeat,
					isRelease: event.isRelease,
					...(event.now !== undefined ? { now: event.now } : {}),
				});
				if (!allowed) return { handled: false, reason: "confirm-key-guard" };
				const action: DialogAction = active.kind === "approval" ? "approve" : "confirm";
				const outcome = settleActiveInternal(action);
				return { handled: outcome.ok, settled: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.code }) };
			}
			return { handled: false, reason: "keyboard-submit-forbidden" };
		},
		handlePointer(event) {
			if (disposed) return { handled: false, submitted: false, reason: "disposed" };
			if (
				event === null ||
				typeof event !== "object" ||
				(event.type !== "move" && event.type !== "click") ||
				typeof event.x !== "number" ||
				typeof event.y !== "number" ||
				!Number.isFinite(event.x) ||
				!Number.isFinite(event.y) ||
				event.x < 0 ||
				event.y < 0
			) {
				return { handled: false, submitted: false, reason: "invalid-pointer-event" };
			}
			const active = activeRequest();
			if (active === null) return { handled: false, submitted: false, reason: "no-modal" };
			const policy = pointerPolicy(active.kind);
			if (isPointerInert(active.kind)) {
				return { handled: false, submitted: false, reason: "pointer-inert" };
			}
			if (event.type === "move") return { handled: false, submitted: false, reason: "hover-inert" };
			if (!policy.select) return { handled: false, submitted: false, reason: "selection-forbidden" };
			const payload = active.payload as { readonly options?: readonly string[] };
			const optionCount = payload.options?.length ?? 0;
			const selection = optionCount > 0 ? Math.max(0, Math.min(optionCount - 1, Math.trunc(event.y))) : undefined;
			return {
				handled: true,
				submitted: false,
				...(selection !== undefined ? { selection } : {}),
			};
		},
		setTranscript(lines) {
			transcript = Array.isArray(lines) ? lines.map((line) => String(line)) : [];
			if (started) tui.requestRender();
		},
		requestRender() {
			if (started) tui.requestRender();
		},
		triggerMockApproval(title) {
			const handle = host.requestDialog({
				kind: "approval",
				title,
				body: "Mock feature requests approval through the native host port.",
				options: ["approve", "deny"],
			});
			if (!handle.ok) return handle;
			void handle.result.then(
				(result) => {
					if (result.action === "approve") {
						mockRuns += 1;
						lastMockTitle = title;
						if (started) tui.requestRender();
					}
				},
				() => {
					// A disposed/aborted mock request is ignored fail-closed.
				},
			);
			return handle;
		},
		render,
		start() {
			if (disposed) throw new Error("Native UI host spike is disposed");
			if (started) throw new Error("Native UI host spike already started");
			if (!rootAdded) {
				rootAdded = true;
				tui.addChild({
					render: (width) => host.render(width),
					invalidate: () => editor.invalidate(),
				});
			}
			syncFocus();
			try {
				tui.start();
				started = true;
			} catch (error) {
				started = false;
				try {
					tui.stop();
				} catch {
					// Best-effort restore after a failed start.
				}
				throw error;
			}
		},
		invalidateSession(reason?: string) {
			if (disposed) return;
			clearPendingDialogs(reason ?? "session changed");
			sessionPicker = null;
			syncFocus();
			if (started) tui.requestRender();
		},
		stop() {
			if (!started) return;
			started = false;
			clearPendingDialogs("native host stopped");
			sessionPicker = null;
			syncFocus();
			tui.stop();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			if (started) {
				started = false;
				tui.stop();
			}
			clearPendingDialogs("native host disposed");
			sessionPicker = null;
			syncFocus();
		},
		isStarted() {
			return started;
		},
	} as NativeSpikeHost;

	// Runtime port adapters proving the host can drive headless contracts without
	// permitting any Pi extension host dependency to appear in the product path.
	function attachAbort(signal: AbortSignal | undefined, requestId: string): () => void {
		if (signal === undefined) return () => {};
		const onAbort = (): void => {
			cancelDialogById(requestId, "aborted");
		};
		if (signal.aborted) {
			onAbort();
			return () => {};
		}
		signal.addEventListener("abort", onAbort, { once: true });
		return () => signal.removeEventListener("abort", onAbort);
	}

	function safeRequestId(value: unknown): string {
		return value !== null &&
			typeof value === "object" &&
			typeof (value as { requestId?: unknown }).requestId === "string"
			? (value as { requestId: string }).requestId
			: "invalid";
	}

	function validPortTimeout(value: unknown): boolean {
		return value === undefined || (typeof value === "number" && Number.isFinite(value) && value > 0);
	}

	const decisionPort: DecisionPort = {
		async request(request: ContractDialogRequest): Promise<ContractDialogResult> {
			if (
				request === null ||
				typeof request !== "object" ||
				Array.isArray(request) ||
				typeof request.requestId !== "string" ||
				typeof request.title !== "string" ||
				request.title.trim().length === 0 ||
				(request.body !== undefined && typeof request.body !== "string")
			) {
				return { requestId: safeRequestId(request), action: "cancel" };
			}
			let nativeKind: DialogKind | null = null;
			if (request.kind === "tool_approval" || request.kind === "approval") nativeKind = "approval";
			else if (request.kind === "confirm") nativeKind = "confirm";
			if (nativeKind === null) {
				// Unsupported decision kinds are refused fail-closed without opening a dialog.
				return { requestId: request.requestId, action: "cancel" };
			}
			const handle = host.requestDialog({
				kind: nativeKind,
				title: request.title,
				...(request.body !== undefined ? { body: request.body } : {}),
				options: nativeKind === "approval" ? ["approve", "deny"] : ["confirm", "cancel"],
			});
			if (!handle.ok) return { requestId: request.requestId, action: "cancel" };
			const result = await handle.result;
			if (nativeKind === "approval") {
				return {
					requestId: request.requestId,
					action: result.action === "approve" ? "approve" : result.action === "deny" ? "deny" : "cancel",
				};
			}
			return {
				requestId: request.requestId,
				action: result.action === "confirm" ? "approve" : "cancel",
			};
		},
	};
	const approvalPort: ToolApprovalPort = {
		async requestApproval(request: ToolApprovalRequest, portOptions): Promise<ToolApprovalResult> {
			const requestId = safeRequestId(request);
			if (
				request === null ||
				typeof request !== "object" ||
				Array.isArray(request) ||
				typeof request.requestId !== "string" ||
				request.requestId.trim().length === 0 ||
				typeof request.toolCallId !== "string" ||
				typeof request.toolName !== "string" ||
				typeof request.title !== "string" ||
				request.title.trim().length === 0 ||
				(request.body !== undefined && typeof request.body !== "string") ||
				!validPortTimeout(request.timeoutMs)
			) {
				return { requestId, status: "error", reason: "invalid approval request" };
			}
			const signal = portOptions?.signal;
			if (signal?.aborted) {
				return { requestId: request.requestId, status: "cancelled", reason: "aborted" };
			}
			const handle = host.requestDialog({
				kind: "approval",
				title: request.title,
				...(request.body !== undefined ? { body: request.body } : {}),
				...(request.timeoutMs !== undefined ? { expiresAt: clock() + request.timeoutMs } : {}),
				options: ["approve", "deny"],
			});
			if (!handle.ok) {
				return { requestId: request.requestId, status: "unavailable", reason: handle.reason };
			}
			const detach = attachAbort(signal, handle.requestId);
			try {
				const result = await handle.result;
				const status =
					result.action === "approve"
						? "approved"
						: result.action === "deny"
							? "denied"
							: result.action === "timeout"
								? "timeout"
								: "cancelled";
				return { requestId: request.requestId, status };
			} catch {
				return { requestId: request.requestId, status: "error", reason: "approval port failed" };
			} finally {
				detach();
			}
		},
	};
	const questionPort: QuestionPort = {
		async ask(request, askOptions) {
			const requestId = safeRequestId(request);
			if (
				request === null ||
				typeof request !== "object" ||
				Array.isArray(request) ||
				typeof request.requestId !== "string" ||
				!Array.isArray(request.questions) ||
				request.questions.length === 0 ||
				!validPortTimeout(request.timeoutMs)
			) {
				return { requestId, status: "error", reason: "invalid question request" };
			}
			const prompt = request.questions[0];
			if (
				prompt === null ||
				typeof prompt !== "object" ||
				typeof prompt.id !== "string" ||
				typeof prompt.question !== "string" ||
				!Array.isArray(prompt.options) ||
				prompt.options.some(
					(option: { readonly label?: unknown } | null) =>
						option === null ||
						typeof option !== "object" ||
						typeof option.label !== "string" ||
						option.label.trim().length === 0,
				)
			) {
				return { requestId, status: "error", reason: "invalid question prompt" };
			}
			if (request.questions.length !== 1 || prompt.multiSelect) {
				return {
					requestId,
					status: "unavailable",
					reason: "multi-question and multiSelect are not supported by the native host spike yet",
				};
			}
			const signal = askOptions?.signal;
			if (signal?.aborted) {
				return { requestId: request.requestId, status: "cancelled", reason: "aborted" };
			}
			const handle = host.requestDialog({
				kind: "question",
				title: prompt.question.trim().length > 0 ? prompt.question : "Question",
				...(prompt.header !== undefined ? { body: prompt.header } : {}),
				...(request.timeoutMs !== undefined ? { expiresAt: clock() + request.timeoutMs } : {}),
				options: prompt.options.map((option: { readonly label: string }) => option.label),
			});
			if (!handle.ok) {
				return { requestId: request.requestId, status: "unavailable", reason: handle.reason };
			}
			const detach = attachAbort(signal, handle.requestId);
			try {
				const result = await handle.result;
				if (result.action === "timeout") {
					return { requestId: request.requestId, status: "timeout", reason: "question timed out" };
				}
				if (result.action === "choose" && result.optionId !== undefined) {
					return {
						requestId: request.requestId,
						status: "answered",
						answers: [{ id: prompt.id, selected: [result.optionId] }],
					};
				}
				return { requestId: request.requestId, status: "cancelled", reason: "cancelled" };
			} catch {
				return { requestId: request.requestId, status: "error", reason: "question port failed" };
			} finally {
				detach();
			}
		},
	};
	const notificationPort: NotificationPort = {
		notify(message) {
			// Spike: notifications are intentionally not painted over active modals;
			// keep state-only wake semantics for caller tests.
			void message;
		},
	};

	Object.defineProperties(host, {
		decisionPort: { value: decisionPort, enumerable: false },
		approvalPort: { value: approvalPort, enumerable: false },
		questionPort: { value: questionPort, enumerable: false },
		notificationPort: { value: notificationPort, enumerable: false },
	});
	return host;
}
