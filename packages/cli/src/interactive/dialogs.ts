import { dialogFrame, type InteractiveMode, type Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	decodePrintableKey,
	getKeybindings,
	Input,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	sliceByColumn,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { AskUserRecord } from "@physgo/ask-user";
import type {
	NotificationMessage,
	QuestionAnswer,
	QuestionOption,
	QuestionPort,
	QuestionPrompt,
	QuestionRequest,
	QuestionResponse,
} from "@physgo/contracts";
import { pauseForHumanInput, redactRuntimeErrorText } from "@physgo/runtime";
import { extractReturnEnvelope } from "@physgo/subagents/return-display";
import { createChoiceState, createConfirmKeyGuard, DIALOG_GLYPHS as glyph, reduceChoice } from "@physgo/ui";
import type { InteractionView } from "../native-tui.ts";
import { askQuestionsInTerminal, type QuestionDialogResult } from "./question-dialog.ts";
import { createScrollRail } from "./scroll-rail.ts";

type DialogSurface = Pick<InteractiveMode, "selectChoice" | "notify" | "mountManagedDialog">;
const CANCEL = "Cancel";
const DONE = "Done";
const ONCE_CHOICES = ["Deny", "Allow once"];
const PERMISSION_CHOICES = ["Deny", "Allow once", "Allow for this session"];
const CUSTOM = "Other (custom answer)";
const REMOVE_CUSTOM = "Remove custom answer";
const TIMED_OUT = Symbol("dialog timed out");
const QUESTION_TIMEOUT = Symbol("question timeout");
const QUESTION_RELEASE = Symbol("question release");
const QUESTION_PARK = Symbol("question park");
const QUESTION_SESSION = Symbol("question session change");
const MAX_ANSWER_LENGTH = 8_192;

const MAX_PREVIEW_CHARS = 64_000;
const SHORT_CONFIRM_CHARS = 2_000;
const PREVIEW_TERMINAL_ROWS = 24;
const PREVIEW_RESERVED_ROWS = 14;

function cleanPreview(value: string): string {
	return redactRuntimeErrorText(value, Number.MAX_SAFE_INTEGER)
		.replace(/\r\n/gu, "\n")
		.replaceAll("\t", "    ")
		.replace(/[\p{Cc}\p{Cf}]/gu, (character) => (character === "\n" ? character : " "));
}

function clean(value: string) {
	return redactRuntimeErrorText(value).replace(
		/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,
		" ",
	);
}

function cleanRow(value: string): string {
	return clean(value).replace(/\s+/gu, " ").trim();
}

function wellFormed(questions: readonly QuestionPrompt[]): boolean {
	const ids = new Set<string>();
	return (
		Array.isArray(questions) &&
		questions.length > 0 &&
		questions.every((question) => {
			if (
				typeof question?.id !== "string" ||
				!question.id.trim() ||
				ids.has(question.id) ||
				typeof question.question !== "string" ||
				!question.question.trim() ||
				(question.header !== undefined && typeof question.header !== "string") ||
				typeof question.multiSelect !== "boolean" ||
				!Array.isArray(question.options)
			) {
				return false;
			}
			ids.add(question.id);
			const labels = new Set<string>();
			return question.options.every((option: QuestionOption) => {
				if (
					typeof option?.label !== "string" ||
					!option.label.trim() ||
					labels.has(option.label) ||
					(option.description !== undefined && typeof option.description !== "string")
				) {
					return false;
				}
				labels.add(option.label);
				return true;
			});
		})
	);
}

async function choose(ui: DialogSurface, title: string, choices: string[], signal: AbortSignal) {
	if (signal.aborted) return undefined;
	let onAbort: () => void = () => {};
	const aborted = new Promise<undefined>((resolve) => {
		onAbort = () => resolve(undefined);
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		const selected = await Promise.race([ui.selectChoice(clean(title), choices, signal), aborted]);
		return !signal.aborted && selected !== undefined && choices.includes(selected) ? selected : undefined;
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

interface ReviewAnswer {
	choice: string;
	note?: string;
}

function permissionText(key: string) {
	const raw =
		key.startsWith("\x1b[200~") && key.endsWith("\x1b[201~")
			? key.slice(6, -6)
			: (decodePrintableKey(key) ?? (key.includes("\x1b") ? "" : key));
	return raw
		.replace(/\r\n?/gu, "\n")
		.replaceAll("\t", "  ")
		.replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? c : ""));
}

function reviewConfirmation(
	ui: DialogSurface,
	text: string,
	choices: string[],
	signal: AbortSignal,
	getTui: () => TUI | undefined,
	theme?: Theme,
	reviewSummary?: string,
): Promise<ReviewAnswer | undefined> {
	if (signal.aborted) return Promise.resolve(undefined);
	return new Promise((resolve) => {
		let lines: string[] = [];
		let showDetails = false;
		function toggleDetails() {
			if (!reviewSummary || state.phase !== "choose") return;
			showDetails = !showDetails;
			layoutWidth = 0;
			resetReview();
			getTui()?.requestRender?.();
		}
		let layoutWidth = 0;
		let layoutRows = 0;
		let terminalWidth: number | undefined;
		let offset = 0;
		const rail = createScrollRail();
		let page = 1;
		let choiceTop = -1;
		const permission = choices === PERMISSION_CHOICES || choices === ONCE_CHOICES;
		const marker = permission ? glyph.unselected : "";
		const labels = permission ? [...choices, "Deny with note: "] : choices;
		const otherIndex = permission ? labels.length - 1 : -1;
		const initial = createChoiceState({
			options: labels.map((label, index) => ({
				id: label,
				label,
				kind: index === otherIndex ? "other" : index === 0 ? "deny" : "approve",
			})),
			allowNotes: permission,
		});
		let state = initial;
		const baseReserved = PREVIEW_RESERVED_ROWS + (permission ? 3 : 0);
		let gap = 0;
		function select(index: number) {
			if (index < 0 || index >= labels.length || state.phase !== "choose") return;
			state = reduceChoice(state, { type: "move", delta: index - state.focusIndex });
		}
		function resetReview() {
			choiceTop = -1;
			state = initial;
			offset = 0;
		}
		let closed = false;
		let unmount = () => {};
		const onAbort = () => finish();
		function finish(choice?: ReviewAnswer) {
			if (closed) return;
			closed = true;
			signal.removeEventListener("abort", onAbort);
			unmount();
			// Flush the dismissal before another identical request can replace it in the same frame.
			if (!signal.aborted) getTui()?.renderNow();
			resolve(choice);
		}

		unmount = ui.mountManagedDialog({
			...rail.selection,
			capturesViewportInput: true,
			invalidate() {},
			render(width) {
				const terminal = getTui()?.terminal;
				const rows = terminal?.rows ?? PREVIEW_TERMINAL_ROWS;
				const box = dialogFrame(theme, width, permission ? "PhysGo Permissions" : "Review changes");
				gap = rows >= baseReserved + labels.length + 6 ? 1 : 0;
				const reserved = baseReserved + gap * (labels.length + 2);
				const visible =
					box.columns >= Math.max(...labels.map((item) => visibleWidth(glyph.focusedPrefix + marker + item))) &&
					rows >= baseReserved;
				if (!visible) {
					resetReview();
					rail.reset();
					return [truncateToWidth("请放大终端后查看。Esc Cancel", width)];
				}
				if (layoutWidth !== width || layoutRows !== rows || terminalWidth !== terminal?.columns) {
					terminalWidth = terminal?.columns;
					layoutRows = rows;
					const body = !showDetails && reviewSummary ? reviewSummary : text;
					lines = wrapTextWithAnsi(body, box.columns);
					layoutWidth = width;
					resetReview();
				}
				page = Math.max(1, rows - reserved);
				offset = Math.min(offset, Math.max(0, lines.length - page));
				const end = Math.min(lines.length, offset + page);
				choiceTop = 2 + end - offset + 2 * gap;
				const selected = state.focusIndex;
				const draft = state.draft.replaceAll("\n", " ");
				const editor = (prefix: string) => {
					const room = Math.max(1, box.columns - visibleWidth(prefix) - 1);
					return (
						prefix +
						sliceByColumn(draft, Math.max(0, visibleWidth(draft) - room), room, true) +
						CURSOR_MARKER +
						(getTui()?.getShowHardwareCursor?.() ? " " : glyph.cursor)
					);
				};
				const hint =
					state.phase === "note"
						? "Enter Submit · Esc Back"
						: selected === otherIndex
							? "Enter Deny with note · Esc Cancel"
							: lines.length > page
								? "↑↓ Select · PgUp/PgDn Scroll · Tab Note · Enter Confirm · Esc Cancel"
								: "↑↓ Select · Tab Note · Enter Confirm · Esc Cancel";
				const detailHint = showDetails ? "D Summary" : "D Details";
				const space = gap ? [box.line("")] : [];
				const status = permission ? "Choose scope" : "↑↓ Select";
				const range =
					!reviewSummary || lines.length > page ? `Lines ${offset + 1}–${end} of ${lines.length} · ` : "";
				return rail.paint(
					box.wrap([
						...lines.slice(offset, end).map((line, i) => box.line(line, i + offset === 0 ? "title" : "text")),
						...space,
						box.line((reviewSummary ? detailHint + " · " : "") + range + status, "hint"),
						...space,
						...labels.flatMap((choice, index) => {
							const prefix =
								(selected === index ? glyph.focusedPrefix : glyph.unfocusedPrefix) + marker + choice;
							const note = state.notes[choice];
							const suffix = note ? ` (Note: ${note.replaceAll("\n", " ").slice(0, 80)})` : "";
							return [
								...(index ? space : []),
								box.line(
									selected === otherIndex && index === otherIndex ? editor(prefix) : prefix + suffix,
									selected === index ? "selected" : "text",
								),
							];
						}),
						...space,
						...(state.phase === "note"
							? [box.line(`Note for ${labels[selected]}:`), box.line(editor(""), "selected")]
							: []),
						box.line(
							permission
								? hint
								: lines.length > page
									? "↑↓ Select · PgUp/PgDn Scroll · Enter · Esc"
									: "Enter Select · Esc Cancel",
							"hint",
						),
					]),
					{ width, top: 1, height: end - offset, total: lines.length, offset, theme },
				);
			},
			handleMouse(event) {
				if (closed || choiceTop < 0) return;
				if (event.type === "click" && event.button === "left") {
					const terminal = getTui()?.terminal;
					if (terminal && (terminal.columns !== terminalWidth || terminal.rows !== layoutRows))
						return { handled: true };
					if (reviewSummary && event.y === choiceTop - 1 - gap) {
						toggleDetails();
						return { handled: true, render: true };
					}
					const index = (event.y - choiceTop) / (1 + gap);
					if (!Number.isInteger(index)) return { handled: true };
					// Pointing selects a visible action. Only explicit keyboard confirmation submits.
					if (event.x >= 2 && event.x < layoutWidth - 2) select(index);
					return { handled: true, render: true };
				}
				if (event.type === "wheel" && event.wheelDelta) {
					offset = Math.max(0, Math.min(offset + event.wheelDelta, lines.length - page));
					return { handled: true, render: true };
				}
				return rail.mouse(event, (next) => {
					offset = next;
				});
			},
			handleInput(key) {
				if (closed || isKeyRelease(key)) return;
				const bindings = getKeybindings();
				if (matchesKey(key, "ctrl+c")) return finish();
				if (bindings.matches(key, "tui.select.cancel") || matchesKey(key, "escape")) {
					if (state.phase !== "note") return finish();
					state = reduceChoice(state, { type: "escape" });
					return;
				}
				// Resize notifications can precede the next paint. Never authorize an invisible selection.
				const terminal = getTui()?.terminal;
				if (terminal && (terminal.columns !== terminalWidth || terminal.rows !== layoutRows)) {
					resetReview();
					return;
				}
				if (choiceTop < 0) return;
				const selected = state.focusIndex;
				// A remapped general selector key is not explicit permission.
				if (matchesKey(key, "enter")) {
					if (isKeyRepeat(key)) return;
					state = reduceChoice(state, { type: "enter" });
					const result = state.settled;
					if (!result) return;
					if (result.type === "other") return finish({ choice: "Other", note: result.text });
					if (result.type === "cancelled") return finish();
					return finish({ choice: result.optionId, note: result.note });
				}
				if (permission && matchesKey(key, "tab")) {
					if (!isKeyRepeat(key)) state = reduceChoice(state, { type: "tab" });
					return;
				}
				if (state.phase !== "choose" || selected === otherIndex) {
					if (matchesKey(key, "backspace")) {
						state = reduceChoice(state, { type: "backspace" });
						return;
					}
					const text = permissionText(key);
					if (state.draft.length + text.length > MAX_ANSWER_LENGTH) {
						finish();
						ui.notify("备注超过 8192 个字符，已取消请求。", "warning");
						return;
					}
					if (text) state = reduceChoice(state, { type: "input", text });
					if (state.phase !== "choose" || text) return;
				}
				if (reviewSummary && matchesKey(key, "d") && !isKeyRepeat(key)) {
					toggleDetails();
					return;
				}
				const up = bindings.matches(key, "tui.select.up");
				const down = bindings.matches(key, "tui.select.down");
				const left = matchesKey(key, "left");
				const right = matchesKey(key, "right");
				const short = lines.length <= page;
				const previous = left || up || (short && key === "k");
				const next = right || down || (short && key === "j");
				if (previous || next) {
					if (!isKeyRepeat(key)) select(selected + (previous ? -1 : 1));
					return;
				}
				if (matchesKey(key, "tab") || matchesKey(key, "shift+tab")) {
					if (!isKeyRepeat(key)) select(selected === 0 ? labels.length - 1 : selected - 1);
					return;
				}
				if (key === "k") offset--;
				else if (key === "j") offset++;
				else if (bindings.matches(key, "tui.select.pageUp")) offset -= page;
				else if (bindings.matches(key, "tui.select.pageDown")) offset += page;
				else if (matchesKey(key, "home")) offset = 0;
				else if (matchesKey(key, "end")) offset = lines.length - page;
				offset = Math.max(0, Math.min(offset, lines.length - page));
			},
		});
		if (closed) unmount();
		else if (signal.aborted) finish();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
}

export function askForCustom(
	ui: DialogSurface,
	title: string,
	signal: AbortSignal,
	initial = "",
	theme?: Theme,
): Promise<string | undefined> {
	if (signal.aborted) return Promise.resolve(undefined);
	return new Promise((resolve) => {
		const input = new Input();
		input.focused = true;
		if (initial) input.setValue(initial);
		let error = "";
		let finished = false;
		let remove = () => {};
		const onAbort = () => finish();
		function finish(value?: string) {
			if (finished) return;
			finished = true;
			signal.removeEventListener("abort", onAbort);
			remove();
			resolve(value);
		}
		input.onEscape = onAbort;
		input.onSubmit = (value) => {
			const answer = value.trim();
			if (!answer || answer.length > MAX_ANSWER_LENGTH) {
				error = "Enter a non-empty answer of up to 8192 characters.";
				return;
			}
			finish(answer);
		};
		remove = ui.mountManagedDialog({
			invalidate() {},
			render(width) {
				const box = dialogFrame(theme, width, "Question");
				return box.wrap([
					...clean(title)
						.split("\n")
						.map((line) => box.line(line, "title")),
					...input.render(box.columns).map((line) => box.line(line, "selected")),
					box.line(error || "Enter  Continue    Esc  Cancel", error ? "error" : "hint"),
				]);
			},
			handleInput(key) {
				if (isKeyRelease(key) || isKeyRepeat(key)) return;
				error = "";
				if (matchesKey(key, "ctrl+c")) finish();
				else input.handleInput(key);
			},
		});
		if (finished) remove();
		else if (signal.aborted) finish();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
}

async function collectAnswer(
	ui: DialogSurface,
	question: QuestionPrompt,
	title: string,
	signal: AbortSignal,
): Promise<QuestionAnswer | undefined> {
	if (!question.options.length) {
		const text = await askForCustom(ui, title, signal, "");
		return text === undefined
			? undefined
			: { id: question.id, selected: [], ...(text.trim() ? { custom: text } : {}) };
	}
	const selected = new Set<string>();
	let custom: string | undefined;
	const choices = question.options.map((option, index) => {
		const description = option.description ? cleanRow(option.description) : "";
		return `${index + 1}. ${cleanRow(option.label)}${description ? ` — ${description}` : ""}`;
	});
	while (!signal.aborted) {
		const rows = choices.map((label, index) =>
			question.multiSelect ? `[${selected.has(question.options[index]!.label) ? "x" : " "}] ${label}` : label,
		);
		const headline = question.multiSelect ? `${title}\nToggle options, then choose Done.` : title;
		const options = [
			CANCEL,
			...rows,
			CUSTOM,
			...(custom ? [REMOVE_CUSTOM] : []),
			...(selected.size || custom ? [DONE] : []),
		];
		const answer = await choose(ui, headline, options, signal);
		if (answer === undefined || answer === CANCEL) return undefined;
		if (answer === DONE) break;
		if (answer === REMOVE_CUSTOM) {
			custom = undefined;
			continue;
		}
		if (answer === CUSTOM) {
			custom = await askForCustom(ui, `${title}\nCustom answer`, signal, custom);
			if (!custom) return undefined;
			if (!question.multiSelect) break;
			continue;
		}
		const option = question.options[rows.indexOf(answer)];
		if (!option) return undefined;
		if (!selected.delete(option.label)) selected.add(option.label);
		if (!question.multiSelect) break;
	}
	if (signal.aborted || (!custom && selected.size === 0)) return undefined;
	return {
		id: question.id,
		selected: question.options.filter((option) => selected.has(option.label)).map((option) => option.label),
		...(custom === undefined ? {} : { custom }),
	};
}

export interface QuestionDialogRequestOptions {
	readonly signal?: AbortSignal;
	/** Serialized or live draft snapshot passed to the question dialog restore path. */
	readonly initialDraft?: unknown;
	/** Restored questions always open independently instead of merging with an active panel. */
	readonly noMerge?: boolean;
}

/** QuestionResponse plus the broker draft snapshot for deferred requests. */
export interface QuestionDialogResponse extends QuestionResponse {
	readonly draft?: unknown;
}

export interface QuestionRecordHooks {
	/** Best-effort append of a structured ask-user record (same recordId merges field-wise). */
	readonly append?: (record: AskUserRecord) => void;
	/** Existing records for idempotent pending-record checks. */
	readonly list?: () => readonly AskUserRecord[];
	/** Override default policy (record when source exists and source !== "main"). */
	readonly shouldRecord?: (request: QuestionRequest) => boolean;
	readonly sessionId?: () => string | undefined;
	/** Draft snapshot sink for defer/park/cancel/timeout (works for main source too). */
	readonly onDraft?: (
		request: QuestionRequest,
		source: string,
		draft: unknown,
		status: "deferred" | "cancelled" | "timeout",
	) => void;
	/** Return true when the host handles delivery, e.g. as a persistent background receipt. */
	readonly onNotification?: (message: NotificationMessage) => boolean | undefined;
}

export type QuestionPortWithOptions = Omit<QuestionPort, "ask"> & {
	ask(request: QuestionRequest, options?: QuestionDialogRequestOptions): Promise<QuestionDialogResponse>;
};

type PortsWithQuestionOptions = Omit<ReturnType<InteractionView["portsForGeneration"]>, "questionPort"> & {
	questionPort: QuestionPortWithOptions;
};

function questionKey(questions: readonly QuestionPrompt[]): string {
	return JSON.stringify(
		questions.map((question) => [
			question.id,
			question.question,
			question.header ?? null,
			question.options.map((option) => [option.label, option.description ?? null]),
			question.multiSelect,
		]),
	);
}

function questionSource(request: QuestionRequest): string {
	const raw = typeof request.source === "string" ? request.source.trim() : "";
	return raw || "main";
}

function questionsForRecord(questions: readonly QuestionPrompt[]): AskUserRecord["questions"] {
	return questions.map((question) => ({
		id: question.id,
		question: question.question,
		...(question.header === undefined ? {} : { header: question.header }),
		options: question.options.map((option) => ({
			label: option.label,
			...(option.description === undefined ? {} : { description: option.description }),
		})),
		multiSelect: question.multiSelect,
	}));
}

function answersForRecord(answers: readonly QuestionAnswer[]): NonNullable<AskUserRecord["answers"]> {
	return answers.map((answer) => ({
		id: answer.id,
		selected: [...answer.selected],
		...(answer.note === undefined ? {} : { note: answer.note }),
		...(answer.custom === undefined ? {} : { custom: answer.custom }),
	}));
}

export function createDialogs(
	get: () => DialogSurface | undefined,
	now = Date.now,
	getTui: () => TUI | undefined = () => undefined,
	getTheme: () => Theme | undefined = () => undefined,
	beforeOpen?: () => void,
	manualWait = false,
	recordHooks?: QuestionRecordHooks,
) {
	let generation = 0;
	let lifetime = new AbortController();
	let active: symbol | undefined;
	let records: QuestionRecordHooks | undefined = recordHooks;

	let nextGroupId = 1;
	let questionQueue: QuestionGroup[] = [];
	const questionGroupsByKey = new Map<string, QuestionGroup>();
	const questionWaitersById = new Map<string, QuestionWaiter>();
	let activeQuestionGroup: QuestionGroup | undefined;

	interface QuestionWaiter {
		readonly requestId: string;
		readonly request: QuestionRequest;
		readonly source: string;
		readonly shouldRecord: boolean;
		readonly initialDraft?: unknown;
		readonly signal?: AbortSignal;
		readonly createdAt: string;
		readonly group: QuestionGroup;
		readonly promise: Promise<QuestionDialogResponse>;
		readonly resolve: (response: QuestionDialogResponse) => void;
		settled: boolean;
		timer?: ReturnType<typeof setTimeout>;
		abortCleanup?: () => void;
		resumeHuman?: () => void;
		forced?: { readonly status: "timeout" | "cancelled"; readonly recordReason: string };
	}

	interface QuestionGroup {
		readonly id: number;
		readonly key: string;
		readonly generation: number;
		readonly questions: readonly QuestionPrompt[];
		readonly sources: string[];
		readonly waiters: Set<QuestionWaiter>;
		readonly ui: DialogSurface;
		readonly requestId: string;
		readonly initialDraft?: unknown;
		readonly done: Promise<void>;
		readonly markDone: () => void;
		state: "queued" | "active" | "closing" | "settled";
		panelController?: AbortController;
		owner?: symbol;
		parkReason?: string;
		cancelCause?: string;
	}

	type GroupPanelOutcome = QuestionDialogResult | { status: "error"; reason?: string };

	const isoNow = () => new Date(now()).toISOString();

	function appendRecord(record: AskUserRecord): void {
		try {
			records?.append?.(record);
		} catch {
			// Best-effort persistence: recording never blocks or alters question safety.
		}
	}

	function listRecords(): readonly AskUserRecord[] {
		try {
			const value = records?.list?.();
			return Array.isArray(value) ? value : [];
		} catch {
			return [];
		}
	}

	function readSessionId(): string | undefined {
		try {
			const id = records?.sessionId?.();
			return typeof id === "string" && id.trim() ? id : undefined;
		} catch {
			return undefined;
		}
	}

	function recordAllowed(request: QuestionRequest, source: string): boolean {
		let requested = false;
		try {
			requested = records?.shouldRecord?.(request) === true;
		} catch {
			requested = false;
		}
		return requested || source !== "main";
	}

	function recordBase(request: QuestionRequest, source: string, requestId: string, createdAt: string) {
		const sessionId = readSessionId();
		return {
			recordId: `ui:${source}:${requestId}`,
			...(sessionId === undefined ? {} : { sessionId }),
			requestId,
			toolCallId: requestId,
			source,
			questions: questionsForRecord(request.questions),
			createdAt,
		};
	}

	function appendPending(request: QuestionRequest, source: string, requestId: string, createdAt: string): void {
		const base = recordBase(request, source, requestId, createdAt);
		if (listRecords().some((record) => record.recordId === base.recordId)) return;
		appendRecord({ ...base, status: "pending", updatedAt: createdAt });
	}

	function appendTerminal(
		base: ReturnType<typeof recordBase>,
		status: AskUserRecord["status"],
		extra: { answers?: readonly QuestionAnswer[]; reason?: string; draft?: unknown },
	): void {
		appendRecord({
			...base,
			status,
			...(extra.answers?.length ? { answers: answersForRecord(extra.answers) } : {}),
			...(extra.reason === undefined ? {} : { reason: extra.reason }),
			...(extra.draft === undefined ? {} : { draft: extra.draft }),
			updatedAt: isoNow(),
		});
	}

	function notifyDraft(
		request: QuestionRequest,
		source: string,
		draft: unknown,
		status: "deferred" | "cancelled" | "timeout",
	): void {
		if (draft === undefined) return;
		try {
			records?.onDraft?.(request, source, draft, status);
		} catch {
			// Best-effort persistence.
		}
	}

	function settleImmediate(
		request: QuestionRequest,
		source: string,
		requestId: string,
		response: QuestionDialogResponse,
		recordStatus: AskUserRecord["status"],
		recordReason?: string,
	): QuestionDialogResponse {
		if (
			wellFormed(request.questions) &&
			typeof requestId === "string" &&
			requestId.trim() !== "" &&
			recordAllowed(request, source)
		) {
			const createdAt = isoNow();
			const base = recordBase(request, source, requestId, createdAt);
			if (!listRecords().some((record) => record.recordId === base.recordId)) {
				appendRecord({ ...base, status: "pending", updatedAt: createdAt });
			}
			appendTerminal(base, recordStatus, { answers: response.answers, reason: recordReason });
		}
		return response;
	}

	function detachGroup(group: QuestionGroup): void {
		const index = questionQueue.indexOf(group);
		if (index >= 0) questionQueue.splice(index, 1);
		if (questionGroupsByKey.get(group.key) === group) questionGroupsByKey.delete(group.key);
		if (activeQuestionGroup === group) activeQuestionGroup = undefined;
	}

	function addSource(group: QuestionGroup, source: string): boolean {
		if (group.sources.includes(source)) return false;
		group.sources.push(source);
		return true;
	}

	function clearWaiterTimer(waiter: QuestionWaiter): void {
		if (waiter.timer !== undefined) {
			clearTimeout(waiter.timer);
			waiter.timer = undefined;
		}
	}

	function clearWaiterAbort(waiter: QuestionWaiter): void {
		waiter.abortCleanup?.();
		waiter.abortCleanup = undefined;
	}

	function closeGroupPanel(group: QuestionGroup, cause?: unknown): void {
		if (group.state === "active") group.state = "closing";
		if (group.panelController && !group.panelController.signal.aborted) group.panelController.abort(cause);
	}

	function settleWaiter(
		waiter: QuestionWaiter,
		response: QuestionDialogResponse,
		info: {
			draft?: unknown;
			draftStatus?: "deferred" | "cancelled" | "timeout";
			recordReason?: string;
		} = {},
	): void {
		if (waiter.settled) return;
		waiter.settled = true;
		const resumeHuman = waiter.resumeHuman;
		waiter.resumeHuman = undefined;
		resumeHuman?.();
		clearWaiterTimer(waiter);
		clearWaiterAbort(waiter);
		const group = waiter.group;
		group.waiters.delete(waiter);
		if (questionWaitersById.get(waiter.requestId) === waiter) questionWaitersById.delete(waiter.requestId);
		if (group.state === "queued" && group.waiters.size === 0) {
			detachGroup(group);
			group.state = "settled";
			group.markDone();
		} else if (group.state === "active" && group.waiters.size === 0) {
			closeGroupPanel(group, QUESTION_RELEASE);
		}
		if (info.draft !== undefined && response.status !== "answered" && response.status !== "error") {
			const draftStatus =
				response.status === "deferred"
					? "deferred"
					: response.status === "timeout"
						? "timeout"
						: (info.draftStatus ?? "cancelled");
			notifyDraft(waiter.request, waiter.source, info.draft, draftStatus);
		}
		if (waiter.shouldRecord) {
			const base = recordBase(waiter.request, waiter.source, waiter.requestId, waiter.createdAt);
			const recordStatus: AskUserRecord["status"] =
				response.status === "answered"
					? "answered"
					: response.status === "deferred"
						? "deferred"
						: response.status === "error"
							? "error"
							: "cancelled";
			const recordReason =
				response.status === "answered"
					? undefined
					: (info.recordReason ??
						response.reason ??
						(response.status === "timeout" ? "timeout" : response.status === "error" ? "error" : "cancel"));
			appendTerminal(base, recordStatus, {
				answers: response.answers,
				reason: recordReason,
				draft: info.draft,
			});
		}
		waiter.resolve(response);
	}

	function cancelQueuedGroup(group: QuestionGroup, reason: string): void {
		if (group.state !== "queued") return;
		const waiters = [...group.waiters];
		detachGroup(group);
		group.state = "settled";
		for (const waiter of waiters) {
			if (waiter.settled) continue;
			const draft = waiter.initialDraft;
			settleWaiter(
				waiter,
				{ requestId: waiter.requestId, status: "cancelled" },
				{
					...(draft === undefined ? {} : { draft, draftStatus: "cancelled" as const }),
					recordReason: reason,
				},
			);
		}
		group.markDone();
	}

	function deferQueuedGroup(group: QuestionGroup, reason: string): void {
		if (group.state !== "queued") return;
		const waiters = [...group.waiters];
		detachGroup(group);
		group.state = "settled";
		for (const waiter of waiters) {
			if (waiter.settled) continue;
			const draft = waiter.initialDraft;
			const response: QuestionDialogResponse = {
				requestId: waiter.requestId,
				status: "deferred",
				reason,
				...(draft === undefined ? {} : { draft }),
			};
			settleWaiter(waiter, response, {
				...(draft === undefined ? {} : { draft, draftStatus: "deferred" as const }),
				recordReason: reason,
			});
		}
		group.markDone();
	}

	function forceLastActiveWaiter(waiter: QuestionWaiter, forced: NonNullable<QuestionWaiter["forced"]>): void {
		clearWaiterTimer(waiter);
		clearWaiterAbort(waiter);
		waiter.forced = forced;
		closeGroupPanel(waiter.group, forced.status === "timeout" ? QUESTION_TIMEOUT : QUESTION_RELEASE);
	}

	function handleWaiterTimeout(waiter: QuestionWaiter): void {
		if (waiter.settled) return;
		const group = waiter.group;
		if (group.state === "queued") {
			settleWaiter(waiter, { requestId: waiter.requestId, status: "timeout" }, { recordReason: "timeout" });
			return;
		}
		if (group.state === "active") {
			if (group.waiters.size > 1) {
				settleWaiter(waiter, { requestId: waiter.requestId, status: "timeout" }, { recordReason: "timeout" });
				return;
			}
			forceLastActiveWaiter(waiter, { status: "timeout", recordReason: "timeout" });
			return;
		}
		settleWaiter(waiter, { requestId: waiter.requestId, status: "timeout" }, { recordReason: "timeout" });
	}

	function handleWaiterAbort(waiter: QuestionWaiter): void {
		if (waiter.settled) return;
		const group = waiter.group;
		if (group.state === "queued") {
			settleWaiter(waiter, { requestId: waiter.requestId, status: "cancelled" }, { recordReason: "abort" });
			return;
		}
		if (group.state === "active") {
			if (group.waiters.size > 1) {
				settleWaiter(waiter, { requestId: waiter.requestId, status: "cancelled" }, { recordReason: "abort" });
				return;
			}
			forceLastActiveWaiter(waiter, { status: "cancelled", recordReason: "abort" });
			return;
		}
		settleWaiter(waiter, { requestId: waiter.requestId, status: "cancelled" }, { recordReason: "abort" });
	}

	function registerWaiterLifecycle(waiter: QuestionWaiter): void {
		const timeoutMs = waiter.request.timeoutMs;
		if (!manualWait && timeoutMs !== undefined) {
			waiter.timer = setTimeout(() => {
				waiter.timer = undefined;
				handleWaiterTimeout(waiter);
			}, timeoutMs);
		}
		const signal = waiter.signal;
		if (!signal) return;
		if (signal.aborted) {
			handleWaiterAbort(waiter);
			return;
		}
		const onAbort = () => handleWaiterAbort(waiter);
		signal.addEventListener("abort", onAbort, { once: true });
		waiter.abortCleanup = () => signal.removeEventListener("abort", onAbort);
	}

	function finishQuestionGroup(group: QuestionGroup, outcome: GroupPanelOutcome): void {
		if (group.state === "settled") return;
		const waiters = [...group.waiters];
		const panelDraft = "draft" in outcome ? outcome.draft : undefined;
		const outcomeAnswers = "answers" in outcome && Array.isArray(outcome.answers) ? outcome.answers : [];
		const parkReason = group.parkReason;
		detachGroup(group);
		group.state = "settled";
		if (group.owner !== undefined && active === group.owner) active = undefined;
		if (activeQuestionGroup === group) activeQuestionGroup = undefined;
		for (const waiter of waiters) {
			if (waiter.settled) continue;
			const draft = panelDraft !== undefined ? panelDraft : waiter.initialDraft;
			if (parkReason !== undefined) {
				const response: QuestionDialogResponse = {
					requestId: waiter.requestId,
					status: "deferred",
					reason: parkReason,
					...(draft === undefined ? {} : { draft }),
					...(outcomeAnswers.length ? { answers: outcomeAnswers } : {}),
				};
				settleWaiter(waiter, response, {
					...(draft === undefined ? {} : { draft, draftStatus: "deferred" as const }),
					recordReason: parkReason,
				});
				continue;
			}
			if (waiter.forced) {
				const forced = waiter.forced;
				const response: QuestionDialogResponse =
					forced.status === "timeout"
						? { requestId: waiter.requestId, status: "timeout" }
						: { requestId: waiter.requestId, status: "cancelled" };
				settleWaiter(waiter, response, {
					...(draft === undefined ? {} : { draft, draftStatus: forced.status }),
					recordReason: forced.recordReason,
				});
				continue;
			}
			if (outcome.status === "answered") {
				settleWaiter(waiter, {
					requestId: waiter.requestId,
					status: "answered",
					answers: outcome.answers,
				});
				continue;
			}
			if (outcome.status === "deferred") {
				const reason = "deferred";
				const response: QuestionDialogResponse = {
					requestId: waiter.requestId,
					status: "deferred",
					reason,
					...(draft === undefined ? {} : { draft }),
					...(outcomeAnswers.length ? { answers: outcomeAnswers } : {}),
				};
				settleWaiter(waiter, response, {
					...(draft === undefined ? {} : { draft, draftStatus: "deferred" as const }),
					recordReason: reason,
				});
				continue;
			}
			if (outcome.status === "error") {
				const reason = outcome.reason ?? "error";
				settleWaiter(waiter, { requestId: waiter.requestId, status: "error", reason }, { recordReason: reason });
				continue;
			}
			const reason = group.cancelCause ?? "cancel";
			settleWaiter(
				waiter,
				{ requestId: waiter.requestId, status: "cancelled" },
				{
					...(draft === undefined ? {} : { draft, draftStatus: "cancelled" as const }),
					recordReason: reason,
				},
			);
		}
		group.markDone();
		drainQuestionQueue();
	}

	async function runFallbackQuestion(group: QuestionGroup, signal: AbortSignal): Promise<GroupPanelOutcome> {
		const answers: QuestionAnswer[] = [];
		const fallbackDraft = group.initialDraft;
		try {
			for (const [index, question] of group.questions.entries()) {
				const counter =
					group.questions.length > 1 ? `Question ${index + 1} of ${group.questions.length}` : undefined;
				const title = [counter, question.header, question.question].filter(Boolean).join("\n");
				const answer = await collectAnswer(group.ui, question, title, signal);
				if (!answer) return { status: "cancelled", answers, draft: fallbackDraft };
				answers.push(answer);
			}
			if (signal.aborted) return { status: "cancelled", answers, draft: fallbackDraft };
			return { status: "answered", answers };
		} catch {
			return signal.aborted
				? { status: "cancelled", answers, draft: fallbackDraft }
				: { status: "error", reason: "error" };
		}
	}

	async function runQuestionGroup(group: QuestionGroup): Promise<void> {
		group.state = "active";
		const owner = Symbol("question dialog owner");
		group.owner = owner;
		active = owner;
		activeQuestionGroup = group;
		const controller = new AbortController();
		group.panelController = controller;
		const panelSignal = AbortSignal.any([lifetime.signal, controller.signal]);
		beforeOpen?.();
		const theme = getTheme();
		const tui = getTui();
		let outcome: GroupPanelOutcome;
		try {
			if (theme && tui) {
				const result = await askQuestionsInTerminal(group.ui, group.questions, panelSignal, theme, tui, {
					requestId: group.requestId,
					...(group.initialDraft === undefined ? {} : { initialDraft: group.initialDraft }),
					sources: group.sources,
					now,
				});
				outcome = result;
			} else {
				outcome = await runFallbackQuestion(group, panelSignal);
			}
		} catch {
			outcome = panelSignal.aborted
				? {
						status: "cancelled",
						answers: [],
						draft: group.initialDraft,
					}
				: { status: "error", reason: "error" };
		}
		finishQuestionGroup(group, outcome);
	}

	function drainQuestionQueue(): void {
		if (active !== undefined || lifetime.signal.aborted) return;
		while (questionQueue.length) {
			const group = questionQueue[0]!;
			if (group.state !== "queued") {
				questionQueue.shift();
				continue;
			}
			if (group.generation !== generation) {
				cancelQueuedGroup(group, "session");
				continue;
			}
			if (group.waiters.size === 0) {
				questionQueue.shift();
				detachGroup(group);
				group.state = "settled";
				group.markDone();
				continue;
			}
			questionQueue.shift();
			void runQuestionGroup(group);
			return;
		}
	}

	async function parkQuestions(reason?: string): Promise<void> {
		const resolvedReason = reason ?? "session-switch";
		const queued = questionQueue.splice(0);
		for (const group of queued) {
			if (group.state === "queued") deferQueuedGroup(group, resolvedReason);
		}
		const activeGroup = activeQuestionGroup;
		if (activeGroup && activeGroup.state !== "settled") {
			activeGroup.parkReason = resolvedReason;
			closeGroupPanel(activeGroup, QUESTION_PARK);
			await activeGroup.done;
		}
	}

	function cancelQuestions(reason = "revoked"): void {
		const queued = questionQueue.splice(0);
		for (const group of queued) {
			if (group.state === "queued") cancelQueuedGroup(group, reason);
		}
		const activeGroup = activeQuestionGroup;
		if (activeGroup && activeGroup.state !== "settled") {
			activeGroup.cancelCause = reason;
			closeGroupPanel(activeGroup, QUESTION_RELEASE);
		}
	}

	function setQuestionRecordHooks(hooks?: QuestionRecordHooks): void {
		records = hooks;
	}

	function dispose() {
		lifetime.abort();
		const queued = questionQueue.splice(0);
		for (const group of queued) {
			if (group.state === "queued") cancelQueuedGroup(group, "session");
		}
		questionWaitersById.clear();
		questionGroupsByKey.clear();
		if (activeQuestionGroup && activeQuestionGroup.state !== "settled") {
			activeQuestionGroup.cancelCause = "session";
			closeGroupPanel(activeQuestionGroup, QUESTION_SESSION);
		}
	}

	function activate(id: number) {
		dispose();
		generation = id;
		lifetime = new AbortController();
		questionQueue = [];
		questionWaitersById.clear();
		questionGroupsByKey.clear();
	}

	function ports(id: number): PortsWithQuestionOptions {
		const valid = () => id === generation && !lifetime.signal.aborted;
		function begin(ui: DialogSurface, requestId: string, timeout?: number, signal?: AbortSignal) {
			if (!valid() || active || !requestId?.trim() || signal?.aborted) return undefined;
			if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2147483647))
				return undefined;
			beforeOpen?.();
			const owner = Symbol("dialog owner");
			active = owner;
			const deadline = new AbortController();
			const resume = manualWait ? pauseForHumanInput() : undefined;
			const timer =
				manualWait || timeout === undefined ? undefined : setTimeout(() => deadline.abort(TIMED_OUT), timeout);
			const combined = AbortSignal.any([lifetime.signal, deadline.signal, ...(signal ? [signal] : [])]);
			return {
				ui,
				signal: combined,
				cancelStatus: () => (combined.reason === TIMED_OUT ? ("timeout" as const) : ("cancelled" as const)),
				close() {
					if (timer !== undefined) clearTimeout(timer);
					resume?.();
					if (active === owner) {
						active = undefined;
						drainQuestionQueue();
					}
				},
			};
		}

		async function confirm(
			requestId: string,
			title: string,
			choices: string[],
			timeout?: number,
			signal?: AbortSignal,
			fullPreview = false,
			reviewSummary?: string,
		) {
			const ui = get();
			if (!ui || !title?.trim()) return undefined;
			const dialog = begin(ui, requestId, timeout, signal);
			if (!dialog) return undefined;
			try {
				const oversized = () => {
					ui.notify("预览内容过长，无法完整显示，已取消确认。", "warning");
					return undefined;
				};
				if (title.length > MAX_PREVIEW_CHARS) return oversized();
				const preview = cleanPreview(title);
				const summary =
					reviewSummary && reviewSummary.length <= MAX_PREVIEW_CHARS ? cleanPreview(reviewSummary) : undefined;
				if (preview.length > MAX_PREVIEW_CHARS) return oversized();
				const guard = createConfirmKeyGuard({ now });
				if (!guard.arm(requestId)) return undefined;
				const theme = getTheme();
				const answer = await (theme || getTui() || fullPreview || preview.length > SHORT_CONFIRM_CHARS
					? reviewConfirmation(dialog.ui, preview, choices, dialog.signal, getTui, theme, summary)
					: choose(dialog.ui, title, choices, dialog.signal).then((choice): ReviewAnswer | undefined =>
							// A selector-only host cannot prove an explicit Enter on the approval row.
							choice === choices[0] ? { choice } : undefined,
						));
				if (dialog.signal.aborted) return dialog.cancelStatus() === "timeout" ? null : undefined;
				if (
					answer?.choice === choices[1] &&
					!guard.check(requestId, { keyId: "Enter", isRepeat: false, isRelease: false, now: now() })
				) {
					return undefined;
				}
				return answer;
			} catch {
				return undefined;
			} finally {
				dialog.close();
			}
		}

		async function askQuestion(
			r: QuestionRequest,
			opts?: QuestionDialogRequestOptions,
		): Promise<QuestionDialogResponse> {
			const requestId = r.requestId;
			const source = questionSource(r);
			const ui = get();
			if (!ui || !wellFormed(r.questions)) {
				return settleImmediate(
					r,
					source,
					requestId,
					{ requestId, status: "unavailable" },
					"error",
					!ui ? "no-ui" : "invalid",
				);
			}
			if (!valid()) return { requestId, status: "cancelled" };
			if (typeof requestId !== "string" || !requestId.trim()) {
				return { requestId: String(requestId ?? ""), status: "cancelled" };
			}
			if (
				r.timeoutMs !== undefined &&
				(!Number.isSafeInteger(r.timeoutMs) || r.timeoutMs <= 0 || r.timeoutMs > 2147483647)
			) {
				return settleImmediate(r, source, requestId, { requestId, status: "cancelled" }, "cancelled", "timeout");
			}
			const existing = questionWaitersById.get(requestId);
			if (existing) return existing.promise;
			if (opts?.signal?.aborted) {
				return settleImmediate(r, source, requestId, { requestId, status: "cancelled" }, "cancelled", "abort");
			}
			const createdAt = isoNow();
			const shouldRecord = recordAllowed(r, source);
			const initialDraft = opts?.initialDraft;
			const key = questionKey(r.questions);
			const mergeable = opts?.noMerge !== true && initialDraft === undefined;
			const groupKey = mergeable ? key : `${key}\u0000noMerge:${nextGroupId}`;
			let group = mergeable ? questionGroupsByKey.get(key) : undefined;
			if (group && group.state !== "queued" && group.state !== "active") group = undefined;
			if (group && (group.generation !== generation || group.parkReason !== undefined)) group = undefined;
			let created = false;
			if (!group) {
				const { promise: done, resolve: markDone } = Promise.withResolvers<void>();
				group = {
					id: nextGroupId++,
					key: groupKey,
					generation,
					questions: r.questions,
					sources: [],
					waiters: new Set(),
					ui,
					requestId,
					...(initialDraft === undefined ? {} : { initialDraft }),
					done,
					markDone,
					state: "queued",
				};
				created = true;
				questionGroupsByKey.set(groupKey, group);
			}
			const { promise, resolve } = Promise.withResolvers<QuestionDialogResponse>();
			const waiter: QuestionWaiter = {
				requestId,
				request: r,
				source,
				shouldRecord,
				...(initialDraft === undefined ? {} : { initialDraft }),
				...(opts?.signal ? { signal: opts.signal } : {}),
				createdAt,
				group,
				promise,
				resolve,
				settled: false,
			};
			group.waiters.add(waiter);
			questionWaitersById.set(requestId, waiter);
			const addedSource = addSource(group, source);
			if (shouldRecord) appendPending(r, source, requestId, createdAt);
			if (manualWait) waiter.resumeHuman = pauseForHumanInput();
			registerWaiterLifecycle(waiter);
			if (created) {
				questionQueue.push(group);
				drainQuestionQueue();
			} else if (group.state === "active" && addedSource) {
				getTui()?.requestRender();
			}
			return promise;
		}

		return {
			approvalPort: {
				async requestApproval(r, opts) {
					const requestId = r.requestId;
					const answer = await confirm(
						requestId,
						[r.title, r.body].filter(Boolean).join("\n"),
						r.sessionChoice === false ? ONCE_CHOICES : PERMISSION_CHOICES,
						r.timeoutMs,
						opts?.signal,
						false,
						r.overview && r.body ? r.title + "\n" + r.overview : undefined,
					);
					const approved = answer?.choice === PERMISSION_CHOICES[1] || answer?.choice === PERMISSION_CHOICES[2];
					return {
						requestId,
						...(answer?.note ? { note: answer.note } : {}),
						...(answer?.choice === "Other" ? { reason: "OTHER" } : {}),
						...(answer?.choice === PERMISSION_CHOICES[2] ? { scope: "session" as const } : {}),
						status: approved
							? "approved"
							: answer?.choice === PERMISSION_CHOICES[0] || answer?.choice === "Other"
								? "denied"
								: answer === null
									? "timeout"
									: "cancelled",
					};
				},
			},
			decisionPort: {
				async request(r, opts) {
					const requestId = r.requestId;
					if (!["workflow_apply", "approval", "tool_approval", "confirm"].includes(r.kind))
						return { requestId, action: "cancel" };
					const label = r.kind === "workflow_apply" ? "Confirm these changes" : "Confirm";
					const summary =
						r.kind === "workflow_apply" && r.body && r.reviewSummary
							? [r.title, r.reviewSummary].join("\n")
							: undefined;
					const answer = await confirm(
						requestId,
						[r.title, r.body].filter(Boolean).join("\n"),
						r.sessionChoice ? PERMISSION_CHOICES : r.sessionChoice === false ? ONCE_CHOICES : [CANCEL, label],
						opts?.timeout,
						opts?.signal,
						r.kind === "workflow_apply",
						summary,
					);
					if (r.sessionChoice !== undefined) {
						const session = answer?.choice === PERMISSION_CHOICES[2];
						return {
							requestId,
							action: session || answer?.choice === PERMISSION_CHOICES[1] ? "approve" : "deny",
							...(session ? { scope: "session" as const } : {}),
							...(answer?.note ? { note: answer.note } : {}),
						};
					}
					return { requestId, action: answer?.choice === label ? "approve" : "cancel" };
				},
			},
			questionPort: {
				manualWait,
				ask: askQuestion,
			},
			notificationPort: {
				notify(message) {
					if (!valid()) return;
					try {
						if (records?.onNotification?.(message) === true) return;
					} catch {
						// Fall back to the ordinary notice if the host could not handle it.
					}
					const body =
						message.source === "subagents" ? extractReturnEnvelope(message.content).prose : message.content;
					get()?.notify(clean(`${message.source}: ${body}`));
				},
			},
		};
	}
	return {
		activate,
		dispose,
		ports,
		isOpen: () => active !== undefined,
		parkQuestions,
		cancelQuestions,
		setQuestionRecordHooks,
	};
}
