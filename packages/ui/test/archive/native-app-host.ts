/**
 * Formal native application host built on PhysgoApp (single TuiAltScreen
 * owner): transcript view component, sidebar/footer/activity components,
 * dialog dock, picker and modal input routing from the formal shell, with
 * headless Runtime ports and fail-closed dialog semantics.
 */

import {
	type AutocompleteItem,
	type Editor,
	isKeyRelease,
	isKeyRepeat,
	parseKey,
	type SelectItem,
	type SlashCommand,
	type Terminal,
} from "@earendil-works/pi-tui";
import type {
	DecisionPort as ContractDecisionPort,
	DialogResult as ContractDialogResult,
	NotificationMessage,
	NotificationPort,
	QuestionPort,
	ToolApprovalPort,
	ToolApprovalRequest,
	ToolApprovalResult,
} from "@physgo/contracts";
import type { DialogBrokerSnapshot } from "../../src/dialog-broker.ts";
import { createDialogBroker, type DialogBroker } from "../../src/dialog-broker.ts";
import {
	createConfirmKeyGuard,
	type DialogAction,
	type DialogKind,
	type DialogRequest,
	type DialogResult,
	isDialogKind,
	pointerPolicy,
	requiresSingleUse,
} from "../../src/dialog-contract.ts";
import type { DockView } from "../../src/dialog-view-native.ts";
import type { FooterModel } from "../../src/footer.ts";
import type { SidebarModel } from "../../src/sidebar.ts";
import { buildTranscript } from "../../src/transcript-model.ts";
import { createTranscriptComponent, type TranscriptViewComponent } from "../../src/transcript-view.ts";
import type {
	NativeSpikeDialogInput,
	NativeSpikeDialogRejection,
	NativeSpikeHost,
	NativeSpikeMockFeature,
	NativeSpikeSession,
	NativeSpikeThemeName,
} from "./native-host-contract.ts";
import { PhysgoApp } from "./shell.ts";

export interface NativeAppPorts {
	readonly decisionPort: ContractDecisionPort;
	readonly approvalPort: ToolApprovalPort;
	readonly questionPort: QuestionPort;
	readonly notificationPort: NotificationPort;
}

export interface NativeAppHost extends NativeSpikeHost {
	setEditorSubmitHandler(handler: ((text: string) => void) | undefined): void;
	setCommands(commands: readonly (SlashCommand | AutocompleteItem)[]): void;
	/** Update rendered session/model metadata without using placeholder labels. */
	setSessionInfo(info: { readonly sessionId?: string; readonly model?: string; readonly thinking?: string }): void;
	/** Clear displayed and queued notifications for the current host view (e.g. /clear). */
	clearNotifications(): void;
	/** Bind host ports to one monotonic session generation; stale generations fail closed. */
	portsForGeneration(generation: number): NativeAppPorts;
	readonly transcriptView: TranscriptViewComponent;
	readonly pendingNotificationCount: number;
}

function nativeThemeToPhysgo(name: NativeSpikeThemeName): { family: "warm-clay"; appearance: "dark" | "light" } {
	if (name === "dark") return { family: "warm-clay", appearance: "dark" };
	return { family: "warm-clay", appearance: "light" };
}

function sidebarModelFor(
	cwd: string,
	sessionId: string,
	sessions: readonly NativeSpikeSession[],
	runs: number,
	lastTitle: string | null,
): SidebarModel {
	const rows = [
		{ id: "cwd", kind: "card" as const, title: "PhysGo", meta: cwd },
		{ id: "session", kind: "row" as const, title: `session ${sessionId}`, meta: `${sessions.length} saved` },
	];
	if (lastTitle !== null) rows.push({ id: "last", kind: "row" as const, title: "last", meta: lastTitle });
	if (runs > 0) rows.push({ id: "runs", kind: "row" as const, title: "runs", meta: String(runs) });
	return {
		tabs: [
			{ id: "plan", label: "Plan" },
			{ id: "context", label: "Context" },
			{ id: "subagents", label: "Subagents" },
			{ id: "discuss", label: "Discuss" },
		],
		activeTab: "plan",
		sections: [{ header: "Session", rows }],
		hint: "native editor",
	};
}

export function createNativeAppHost(options: {
	readonly terminal: Terminal;
	readonly cwd?: string;
	readonly sessionId?: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly sessions?: readonly NativeSpikeSession[];
	readonly theme?: NativeSpikeThemeName;
	readonly now?: () => number;
	readonly onExit?: (code: number) => void;
	readonly onInterrupt?: () => boolean;
}): NativeAppHost {
	if (options === null || typeof options !== "object" || options.terminal === undefined) {
		throw new TypeError("createNativeAppHost: terminal is required");
	}
	const terminal = options.terminal;
	if (
		!Number.isSafeInteger(terminal.columns) ||
		terminal.columns < 1 ||
		!Number.isSafeInteger(terminal.rows) ||
		terminal.rows < 1
	) {
		throw new RangeError("createNativeAppHost: terminal dimensions must be positive integers");
	}
	const clock = options.now ?? (() => Date.now());
	const cwd = options.cwd ?? process.cwd();
	let sessionId = options.sessionId ?? "native-app-session";
	let sessionModel = options.model ?? "unknown";
	let sessionThinking = options.thinking ?? "off";
	let themeName: NativeSpikeThemeName = options.theme ?? "dark";
	const broker = createDialogBroker({ now: clock, sessionId, maxQueue: 16 });
	const guard = createConfirmKeyGuard({ now: clock });
	const pending = new Map<string, { resolve: (result: DialogResult) => void }>();
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	let started = false;
	let startedByRender = false;
	let disposed = false;
	let activeGeneration = 1;
	let cols = terminal.columns;
	let rows = terminal.rows;
	let sessions: NativeSpikeSession[] = [...(options.sessions ?? [])];
	let mockRuns = 0;
	let lastMockTitle: string | null = null;
	let dialogIndex = 0;
	let dialogSelection = 0;
	let lastActiveRequestId: string | null = null;
	let appDialogOpen = false;
	let appDialogRequestId: string | null = null;
	let pickerOpen = false;
	let pickerItems: SelectItem[] = [];
	let pickerSelectedIndex = 0;
	let pickerFilter = "";
	let editorSubmitHandler: ((text: string) => void) | undefined;
	let transcriptLines: string[] = [];
	const notifications: NotificationMessage[] = [];
	const flushedNotifications: string[] = [];

	const transcriptView = createTranscriptComponent(buildTranscript(transcriptEntries(transcriptLines)));
	const app = new PhysgoApp({
		terminal,
		cwd,
		theme: nativeThemeToPhysgo(themeName),
		transcript: transcriptView,
		sidebar: sidebarModelFor(cwd, sessionId, sessions, mockRuns, lastMockTitle),
		footer: {
			cwd,
			sessionName: sessionId,
			model: sessionModel,
			thinking: sessionThinking,
		} satisfies FooterModel,
		commands: [
			{ value: "/new", label: "/new", description: "Start a new session" },
			{ value: "/resume", label: "/resume", description: "Resume an existing session" },
			{ value: "/fork", label: "/fork", description: "Fork the current session" },
			{ value: "/clear", label: "/clear", description: "Clear transcript" },
			{ value: "/quit", label: "/quit", description: "Quit" },
		],
		onInterrupt: options.onInterrupt ?? (() => false),
		...(options.onExit === undefined ? {} : { onExit: options.onExit }),
	});
	const editor = app.editor as Editor;
	// Keep the original transcript component scroll wiring but drive the formal
	// editor submit path so external handlers still receive submitted text.
	editor.onSubmit = (text: string) => {
		editor.addToHistory(text);
		editor.setText("");
		editor.invalidate();
		editorSubmitHandler?.(text);
		app.tui.requestRender();
	};

	function transcriptEntries(lines: readonly string[]) {
		const entries = [];
		for (const [index, line] of lines.entries()) {
			for (const [partIndex, part] of line.split(/\r?\n/).entries()) {
				entries.push({
					type: "system" as const,
					id: `line:${index}:${partIndex}`,
					text: part,
					standalone: true,
				});
			}
		}
		return entries;
	}

	function refreshTranscript(): void {
		const notices = flushedNotifications.map((line, index) => ({
			type: "system" as const,
			id: `notice:${index}`,
			text: line,
			standalone: true,
		}));
		transcriptView.setDocument(buildTranscript([...transcriptEntries(transcriptLines), ...notices]));
		app.setTranscriptComponent(transcriptView);
		app.tui.invalidate();
		app.tui.requestRender();
	}

	function refreshSidebar(): void {
		app.setSidebarModel(sidebarModelFor(cwd, sessionId, sessions, mockRuns, lastMockTitle));
	}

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
		const timer = setTimeout(
			() => {
				timers.delete(request.requestId);
				if (disposed) return;
				expireOverdueInternal(Math.max(clock(), expiresAt));
			},
			Math.max(0, expiresAt - clock()),
		);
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
	function flushNotifications(): void {
		if (notifications.length === 0) return;
		while (notifications.length > 0) {
			const message = notifications.shift();
			if (message === undefined) break;
			flushedNotifications.push(`notice [${message.source}]: ${message.content}`);
		}
		refreshTranscript();
	}
	function buildDockView(request: DialogRequest, snapshot: DialogBrokerSnapshot): DockView {
		const payload = request.payload as {
			readonly title?: string;
			readonly body?: string;
			readonly options?: readonly string[];
		};
		const labels = payload.options ?? [];
		const options = labels.map((label, index) => {
			const focused = index === dialogSelection;
			return {
				id: `opt:${index}`,
				label,
				marker: "single" as const,
				focused,
				selected: focused,
			};
		});
		return {
			kind: request.kind as DockView["kind"],
			title: payload.title ?? request.kind,
			...(snapshot.totalActive > 1 ? { progress: { current: snapshot.position, total: snapshot.totalActive } } : {}),
			...(payload.body !== undefined ? { body: payload.body } : {}),
			...(options.length > 0 ? { options } : {}),
		};
	}
	function optionLabels(): string[] {
		const active = activeRequest();
		const payload = active?.payload as { readonly options?: readonly string[] };
		return [...(payload?.options ?? [])];
	}
	function clampSelection(): void {
		const count = optionLabels().length;
		dialogSelection = count <= 0 ? 0 : Math.max(0, Math.min(count - 1, dialogSelection));
	}
	function syncDialog(): void {
		const active = activeRequest();
		if (active === null) {
			if (appDialogOpen) {
				app.closeDialog();
				appDialogOpen = false;
				appDialogRequestId = null;
			}
			if (!disposed) flushNotifications();
			return;
		}
		clampSelection();
		const view = buildDockView(active, activeSnapshot());
		if (!appDialogOpen || appDialogRequestId !== active.requestId) {
			appDialogRequestId = active.requestId;
			appDialogOpen = true;
			app.openDialog(view, {
				onAction: (action, optionId, text) => handleDockAction(action, optionId, text),
				onCancel: () => {
					cancelActiveInternal();
				},
				onInput: (data) => {
					handleModalInput(data);
					return true;
				},
				onPointerSelect: (id) => {
					const index = Number(id.replace(/^opt:/, ""));
					if (Number.isSafeInteger(index) && index >= 0 && index < optionLabels().length) {
						dialogSelection = index;
						const request = activeRequest();
						if (request !== null) app.setDialogView(buildDockView(request, activeSnapshot()), dialogSelection);
					}
				},
			});
		} else {
			app.setDialogView(view, dialogSelection);
		}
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
		clampSelection();
		syncDialog();
		if (started) app.tui.requestRender();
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
			resolvePending(requestId, Object.freeze({ requestId, action: "cancel", settledAt: clock() }));
		}
		for (const requestId of [...timers.keys()]) clearRequestTimer(requestId);
		guard.disarm();
		lastActiveRequestId = null;
		dialogSelection = 0;
		if (appDialogOpen) {
			app.closeDialog();
			appDialogOpen = false;
			appDialogRequestId = null;
		}
	}
	function settleActiveInternal(
		action: DialogAction,
		optionId?: string,
		text?: string,
	): ReturnType<DialogBroker["settle"]> | { ok: false; status: "rejected"; code: string; reason: string } {
		const active = activeRequest();
		if (active === null)
			return { ok: false, status: "rejected", code: "no-active", reason: "No active dialog to settle." };
		const resultInput: {
			requestId: string;
			action: DialogAction;
			settledAt: number;
			optionId?: string;
			text?: string;
		} = { requestId: active.requestId, action, settledAt: clock() };
		if (optionId !== undefined) resultInput.optionId = optionId;
		if (text !== undefined) resultInput.text = text;
		const outcome = broker.settle(resultInput);
		if (outcome.ok) {
			settlePendingTimedOut(outcome.timedOutQueued);
			resolvePending(outcome.result.requestId, outcome.result);
			armActive();
		}
		return outcome;
	}
	function cancelActiveInternal():
		| ReturnType<DialogBroker["cancel"]>
		| { ok: false; status: "rejected"; code: string; reason: string } {
		const active = activeRequest();
		if (active === null)
			return { ok: false, status: "rejected", code: "no-active", reason: "No active dialog to cancel." };
		const outcome = broker.cancel(active.requestId, "cancelled by native host");
		if (outcome.ok) {
			settlePendingTimedOut(outcome.timedOutQueued);
			resolvePending(outcome.result.requestId, outcome.result);
			armActive();
		}
		return outcome;
	}
	function handleDockAction(action: DialogAction, optionId?: string, text?: string): void {
		const active = activeRequest();
		if (active === null) return;
		if (action === "confirm" || action === "approve") {
			const labels = optionLabels();
			const chosen = optionId?.startsWith("opt:") ? (labels[Number(optionId.slice(4))] ?? optionId) : optionId;
			settleActiveInternal(action, chosen, text);
		} else if (action === "deny" || action === "cancel") {
			if (action === "cancel") cancelActiveInternal();
			else settleActiveInternal("deny", optionId, text);
		} else if (action === "choose") {
			const labels = optionLabels();
			const chosen = optionId?.startsWith("opt:") ? (labels[Number(optionId.slice(4))] ?? optionId) : optionId;
			settleActiveInternal("choose", chosen ?? labels[dialogSelection], text);
		} else {
			settleActiveInternal(action, optionId, text);
		}
	}
	function handleModalInput(data: string): { handled: boolean; settled?: boolean; reason?: string } {
		if (disposed) return { handled: false, reason: "disposed" };
		if (typeof data !== "string" || data.length === 0) return { handled: false, reason: "invalid-input" };
		const active = activeRequest();
		if (active === null) return { handled: false, reason: "no-modal" };
		const keyId = parseKey(data);
		const isRelease = isKeyRelease(data);
		const isRepeat = isKeyRepeat(data);
		if (isRelease) return { handled: true };
		if (keyId === "escape" && !isRepeat) {
			const outcome = cancelActiveInternal();
			return { handled: outcome.ok, settled: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.code }) };
		}
		const selectable = active.kind === "question" || active.kind === "picker" || active.kind === "settings";
		if (selectable) {
			const labels = optionLabels();
			if (keyId === "up") {
				if (labels.length > 0) dialogSelection = (dialogSelection - 1 + labels.length) % labels.length;
				if (appDialogOpen && activeRequest() !== null)
					app.setDialogView(buildDockView(activeRequest()!, activeSnapshot()), dialogSelection);
				return { handled: true };
			}
			if (keyId === "down") {
				if (labels.length > 0) dialogSelection = (dialogSelection + 1) % labels.length;
				if (appDialogOpen && activeRequest() !== null)
					app.setDialogView(buildDockView(activeRequest()!, activeSnapshot()), dialogSelection);
				return { handled: true };
			}
			if (keyId !== undefined && /^[1-9]$/.test(keyId)) {
				const index = Number(keyId) - 1;
				if (index < labels.length) {
					dialogSelection = index;
					if (appDialogOpen && activeRequest() !== null) {
						app.setDialogView(buildDockView(activeRequest()!, activeSnapshot()), dialogSelection);
					}
					return { handled: true };
				}
			}
			if (keyId === "enter" && !isRepeat) {
				const outcome = settleActiveInternal("choose", labels[dialogSelection]);
				return { handled: outcome.ok, settled: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.code }) };
			}
			return { handled: true };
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
			if (active.kind === "approval" && keyId === "d" && !isRepeat) {
				const outcome = settleActiveInternal("deny");
				return { handled: outcome.ok, settled: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.code }) };
			}
			return { handled: true };
		}
		return { handled: true };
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
			requestId: `app-dialog-${dialogIndex}`,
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
			reason: "Native UI host has been disposed; dialog request refused fail-closed.",
		};
	}
	function sessionMatches(session: NativeSpikeSession, query: string): boolean {
		const lower = query.toLowerCase();
		return session.id.toLowerCase().startsWith(lower) || session.title.toLowerCase().startsWith(lower);
	}
	function refreshPicker(): void {
		if (!pickerOpen) return;
		const items: SelectItem[] = sessions
			.filter((session) => sessionMatches(session, pickerFilter))
			.map((session) => ({
				value: session.id,
				label: session.title,
				description: session.updatedAt ? `${session.id} · ${session.updatedAt}` : session.id,
			}));
		pickerItems = items;
		pickerSelectedIndex = Math.max(0, Math.min(pickerSelectedIndex, Math.max(0, items.length - 1)));
		const view = {
			title: `Sessions${pickerFilter ? `: ${pickerFilter}` : ""}`,
			items: items.map((item) => ({ id: item.value, label: item.label, description: item.description })),
			selectedIndex: pickerSelectedIndex,
			hint: "↑↓ select · Enter open · Esc close",
		};
		app.openPicker(view, {
			onSelect: (id) => {
				pickerOpen = false;
				app.closePicker();
				lastPickedSession = id;
			},
			onCancel: () => {
				pickerOpen = false;
				app.closePicker();
			},
		});
	}
	let lastPickedSession: string | null = null;
	function setSessionInfo(info: {
		readonly sessionId?: string;
		readonly model?: string;
		readonly thinking?: string;
	}): void {
		if (info.sessionId !== undefined) {
			if (typeof info.sessionId !== "string" || info.sessionId.trim().length === 0) {
				throw new Error("native app host sessionId must be a non-empty string");
			}
			sessionId = info.sessionId;
		}
		if (info.model !== undefined) {
			if (typeof info.model !== "string" || info.model.trim().length === 0) {
				throw new Error("native app host model label must be a non-empty string");
			}
			sessionModel = info.model;
		}
		if (info.thinking !== undefined) {
			if (typeof info.thinking !== "string" || info.thinking.trim().length === 0) {
				throw new Error("native app host thinking label must be a non-empty string");
			}
			sessionThinking = info.thinking;
		}
		refreshSidebar();
		app.setFooterModel({
			cwd,
			sessionName: sessionId,
			model: sessionModel,
			thinking: sessionThinking,
		} satisfies FooterModel);
		app.tui.invalidate();
		app.tui.requestRender();
	}
	function setTranscript(lines: readonly string[]): void {
		transcriptLines = Array.isArray(lines) ? lines.map((line) => String(line)) : [];
		refreshTranscript();
	}

	const decisionPort: ContractDecisionPort = {
		async request(request): Promise<ContractDialogResult> {
			if (
				request === null ||
				typeof request !== "object" ||
				Array.isArray(request) ||
				typeof request.requestId !== "string" ||
				typeof request.title !== "string" ||
				request.title.trim().length === 0 ||
				(request.body !== undefined && typeof request.body !== "string")
			) {
				return { requestId: "invalid", action: "cancel" };
			}
			let nativeKind: DialogKind | null = null;
			if (request.kind === "tool_approval" || request.kind === "approval") nativeKind = "approval";
			else if (request.kind === "confirm" || request.kind === "workflow_apply") nativeKind = "confirm";
			if (nativeKind === null) return { requestId: request.requestId, action: "cancel" };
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
			return { requestId: request.requestId, action: result.action === "confirm" ? "approve" : "cancel" };
		},
	};
	function attachAbort(signal: AbortSignal | undefined, requestId: string): () => void {
		if (signal === undefined) return () => {};
		const onAbort = (): void => {
			const active = activeRequest();
			if (active?.requestId === requestId) cancelActiveInternal();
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
				(request.timeoutMs !== undefined &&
					(typeof request.timeoutMs !== "number" || !Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0))
			) {
				return { requestId, status: "error", reason: "invalid approval request" };
			}
			const signal = portOptions?.signal;
			if (signal?.aborted) return { requestId: request.requestId, status: "cancelled", reason: "aborted" };
			const handle = host.requestDialog({
				kind: "approval",
				title: request.title,
				...(request.body !== undefined ? { body: request.body } : {}),
				...(request.timeoutMs !== undefined ? { expiresAt: clock() + request.timeoutMs } : {}),
				options: ["approve", "deny"],
			});
			if (!handle.ok) return { requestId: request.requestId, status: "unavailable", reason: handle.reason };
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
				(request.timeoutMs !== undefined &&
					(typeof request.timeoutMs !== "number" || !Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0))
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
					reason: "multi-question and multiSelect are not supported by the native host yet",
				};
			}
			const signal = askOptions?.signal;
			if (signal?.aborted) return { requestId: request.requestId, status: "cancelled", reason: "aborted" };
			const handle = host.requestDialog({
				kind: "question",
				title: prompt.question.trim().length > 0 ? prompt.question : "Question",
				...(prompt.header !== undefined ? { body: prompt.header } : {}),
				...(request.timeoutMs !== undefined ? { expiresAt: clock() + request.timeoutMs } : {}),
				options: prompt.options.map((option: { readonly label: string }) => option.label),
			});
			if (!handle.ok) return { requestId: request.requestId, status: "unavailable", reason: handle.reason };
			const detach = attachAbort(signal, handle.requestId);
			try {
				const result = await handle.result;
				if (result.action === "timeout")
					return { requestId: request.requestId, status: "timeout", reason: "question timed out" };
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
		notify(message: NotificationMessage): void {
			if (disposed) return;
			notifications.push({
				source: message.source,
				content: message.content,
				...(message.details === undefined ? {} : { details: message.details }),
			});
			if (activeRequest() === null) flushNotifications();
		},
	};

	let commandOptions: AutocompleteItem[] = [];
	const commandAutocomplete: NativeSpikeHost["autocomplete"] = {
		triggerCharacters: ["/"],
		async getSuggestions(lines, cursorLine, cursorCol) {
			const line = lines[cursorLine] ?? "";
			const beforeCursor = line.slice(0, cursorCol);
			const match = /(^|\s)(\/[a-zA-Z0-9_-]*)$/.exec(beforeCursor);
			if (!match) return null;
			const prefix = match[2] ?? "";
			if (commandOptions.some((item) => item.value === prefix)) return null;
			const items = commandOptions.filter((item) => item.value.startsWith(prefix));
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
	editor.setAutocompleteProvider(commandAutocomplete);

	const host: NativeAppHost = {
		editor,
		broker,
		terminal,
		autocomplete: commandAutocomplete,
		decisionPort,
		approvalPort,
		questionPort,
		notificationPort,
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
			if (name !== "dark" && name !== "light" && name !== "no-color")
				throw new RangeError(`Unknown native app theme: ${String(name)}`);
			themeName = name;
			app.setTheme("warm-clay", nativeThemeToPhysgo(name).appearance);
		},
		resize(nextCols, nextRows) {
			if (!Number.isSafeInteger(nextCols) || nextCols < 1 || !Number.isSafeInteger(nextRows) || nextRows < 1) {
				throw new RangeError("resize requires positive integer columns and rows");
			}
			cols = nextCols;
			rows = nextRows;
			(terminal as unknown as { columns: number }).columns = nextCols;
			(terminal as unknown as { rows: number }).rows = nextRows;
			app.refreshLayout();
		},
		setSidebarOpen(open) {
			app.setSidebarVisible(open === true);
		},
		setSessions(nextSessions) {
			sessions = [...nextSessions];
			refreshSidebar();
		},
		openSessionPicker(filter = "") {
			pickerFilter = filter;
			pickerOpen = true;
			pickerSelectedIndex = 0;
			refreshPicker();
		},
		setSessionFilter(filter) {
			pickerFilter = filter;
			pickerSelectedIndex = 0;
			refreshPicker();
		},
		moveSessionSelection(delta) {
			if (!pickerOpen || pickerItems.length === 0 || !Number.isFinite(delta)) return;
			pickerSelectedIndex = Math.max(0, Math.min(pickerItems.length - 1, pickerSelectedIndex + Math.trunc(delta)));
			refreshPicker();
		},
		confirmSessionSelection() {
			if (!pickerOpen) return null;
			const item = pickerItems[pickerSelectedIndex];
			if (!item) return null;
			pickerOpen = false;
			app.closePicker();
			return lastPickedSession ?? item.value;
		},
		cancelSessionPicker() {
			if (!pickerOpen) return;
			pickerOpen = false;
			app.closePicker();
		},
		requestDialog(input) {
			if (disposed) return rejectUnavailable();
			if (input === null || typeof input !== "object" || Array.isArray(input))
				return { ok: false, code: "invalid-request", reason: "dialog input must be an object" };
			if (!isDialogKind(input.kind))
				return { ok: false, code: "invalid-request", reason: "dialog kind is not supported" };
			if (typeof input.title !== "string" || input.title.trim().length === 0 || input.title.length > 200)
				return {
					ok: false,
					code: "invalid-request",
					reason: "dialog title must be a non-empty string (<=200 chars)",
				};
			if (input.body !== undefined && (typeof input.body !== "string" || input.body.length > 20000))
				return { ok: false, code: "invalid-request", reason: "dialog body must be a string (<=20000 chars)" };
			let normalizedOptions: readonly string[] | undefined;
			if (input.options !== undefined) {
				if (!Array.isArray(input.options) || input.options.length > 64)
					return {
						ok: false,
						code: "invalid-request",
						reason: "dialog options must be an array of at most 64 strings",
					};
				const options: string[] = [];
				for (const option of input.options) {
					if (typeof option !== "string" || option.trim().length === 0 || option.length > 200)
						return {
							ok: false,
							code: "invalid-request",
							reason: "each dialog option must be a non-empty string (<=200 chars)",
						};
					options.push(option);
				}
				normalizedOptions = options;
			}
			if (
				input.expiresAt !== undefined &&
				(typeof input.expiresAt !== "number" || !Number.isFinite(input.expiresAt) || input.expiresAt < 0)
			)
				return { ok: false, code: "invalid-request", reason: "expiresAt must be a finite non-negative number" };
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
			if (started) app.tui.requestRender();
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
			const active = activeRequest();
			if (event.keyId === "Escape") {
				if (active !== null) {
					const outcome = cancelActiveInternal();
					return { handled: outcome.ok, settled: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.code }) };
				}
				if (pickerOpen) {
					host.cancelSessionPicker();
					return { handled: true };
				}
				return { handled: false, reason: "no-modal" };
			}
			if (active === null) return { handled: false, reason: "no-modal" };
			const selectable = active.kind === "question" || active.kind === "picker" || active.kind === "settings";
			if (selectable) {
				if (event.keyId === "Enter" && !event.isRepeat && !event.isRelease)
					return { handled: false, reason: "keyboard-submit-forbidden" };
				return { handled: false, reason: "unhandled-key" };
			}
			if (active.kind === "approval" || active.kind === "confirm") {
				if (event.keyId === "Enter" && !event.isRepeat && !event.isRelease) {
					const allowed = guard.check(active.requestId, {
						keyId: "Enter",
						isRepeat: event.isRepeat,
						isRelease: event.isRelease,
						now: event.now ?? clock(),
					});
					if (!allowed) return { handled: false, reason: "confirm-key-guard" };
					const action: DialogAction = active.kind === "approval" ? "approve" : "confirm";
					const outcome = settleActiveInternal(action);
					return { handled: outcome.ok, settled: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.code }) };
				}
				if (active.kind === "approval" && event.keyId === "d" && !event.isRepeat && !event.isRelease) {
					const outcome = settleActiveInternal("deny");
					return { handled: outcome.ok, settled: outcome.ok, ...(outcome.ok ? {} : { reason: outcome.code }) };
				}
				return { handled: false, reason: "unhandled-key" };
			}
			return { handled: false, reason: "unhandled-key" };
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
			if (policy.select === false && policy.submit === false) {
				return { handled: true, submitted: false, reason: "pointer-inert" };
			}
			if (event.type !== "click") return { handled: true, submitted: false };
			const labels = optionLabels();
			const index = Math.max(0, Math.min(labels.length - 1, Math.floor(event.y)));
			dialogSelection = index;
			if (appDialogOpen && activeRequest() !== null)
				app.setDialogView(buildDockView(activeRequest()!, activeSnapshot()), dialogSelection);
			return { handled: true, submitted: false, ...(labels.length > 0 ? { selection: index } : {}) };
		},
		triggerMockApproval(title) {
			const handle = host.requestDialog({ kind: "confirm", title, options: ["approve", "cancel"] });
			if (!handle.ok) return handle;
			void handle.result.then((result) => {
				if (result.action === "approve" || result.action === "confirm") {
					mockRuns += 1;
					lastMockTitle = title;
					refreshSidebar();
				}
			});
			return handle;
		},
		setTranscript,
		setSessionInfo,
		clearNotifications() {
			if (disposed) return;
			const hadNotifications = notifications.length > 0 || flushedNotifications.length > 0;
			notifications.length = 0;
			flushedNotifications.length = 0;
			if (hadNotifications) refreshTranscript();
		},
		portsForGeneration(generation) {
			if (!Number.isSafeInteger(generation) || generation < 1) {
				throw new RangeError("Native app host generation must be a positive safe integer");
			}
			return {
				decisionPort: {
					async request(request) {
						if (disposed || generation !== activeGeneration) {
							return { requestId: safeRequestId(request), action: "cancel" };
						}
						return decisionPort.request(request);
					},
				},
				approvalPort: {
					async requestApproval(request, portOptions) {
						if (disposed || generation !== activeGeneration) {
							return {
								requestId: safeRequestId(request),
								status: "cancelled",
								reason: disposed ? "native host disposed" : "session changed",
							};
						}
						return approvalPort.requestApproval(request, portOptions);
					},
				},
				questionPort: {
					async ask(request, portOptions) {
						if (disposed || generation !== activeGeneration) {
							return {
								requestId: safeRequestId(request),
								status: "cancelled",
								reason: disposed ? "native host disposed" : "session changed",
							};
						}
						return questionPort.ask(request, portOptions);
					},
				},
				notificationPort: {
					notify(message) {
						if (disposed || generation !== activeGeneration) return;
						return notificationPort.notify(message);
					},
				},
			};
		},
		invalidateSession(reason, nextGeneration) {
			if (disposed) return;
			if (nextGeneration !== undefined) {
				if (!Number.isSafeInteger(nextGeneration) || nextGeneration < 1) {
					throw new RangeError("Native app host generation must be a positive safe integer");
				}
				activeGeneration = nextGeneration;
			}
			const hadNotifications = notifications.length > 0 || flushedNotifications.length > 0;
			notifications.length = 0;
			flushedNotifications.length = 0;
			clearPendingDialogs(reason ?? "session changed");
			if (hadNotifications) refreshTranscript();
			pickerOpen = false;
			app.closePicker();
			if (started) app.tui.requestRender();
		},
		requestRender() {
			if (started) app.tui.requestRender();
		},
		render(width) {
			expireOverdueInternal();
			if (!started && !disposed) {
				app.start();
				started = true;
				startedByRender = true;
			}
			app.tui.invalidate();
			const tui = app.tui as unknown as {
				renderNow?: (force?: boolean) => void;
				getScreenLines?: () => string[];
			};
			tui.renderNow?.(true);
			const screen = tui.getScreenLines?.() ?? [];
			if (screen.length > 0) return [...screen];
			return [...app.tui.render(width ?? terminal.columns)];
		},
		start() {
			if (disposed) throw new Error("Native UI host is disposed");
			if (started) {
				if (startedByRender) {
					startedByRender = false;
					return;
				}
				throw new Error("Native UI host already started");
			}
			app.start();
			started = true;
		},
		stop() {
			if (!started) return;
			started = false;
			startedByRender = false;
			clearPendingDialogs("native host stopped");
			pickerOpen = false;
			app.closePicker();
			app.stop();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			if (started) {
				started = false;
				app.stop();
			}
			clearPendingDialogs("native host disposed");
		},
		isStarted() {
			return started;
		},
		setEditorSubmitHandler(handler) {
			editorSubmitHandler = handler;
		},
		setCommands(commands) {
			commandOptions = commands.map((command) => {
				if ("value" in command) {
					return {
						value: command.value,
						label: command.label ?? command.value,
						...(command.description === undefined ? {} : { description: command.description }),
					};
				}
				return {
					value: command.name,
					label: command.name,
					...(command.description === undefined ? {} : { description: command.description }),
				};
			});
		},
		transcriptView,
		get pendingNotificationCount() {
			return notifications.length;
		},
	};
	refreshTranscript();
	return host;
}
