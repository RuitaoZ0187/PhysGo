// Pure session return summary: turns previous/current session context snapshots
// into bounded, sanitized display lines plus structured changed / attention /
// pending arrays. No filesystem, network, environment, or Pi runtime access.

import type { ModelSelection } from "./session-context-state.ts";

export const MAX_RETURN_SUMMARY_LINES = 20;
export const MAX_RETURN_SUMMARY_CHARS = 4000;

const MAX_ITEM_CHARS = 360;
const MAX_NOTE_CHARS = 240;
const MAX_IDENTITY_CHARS = 300;
const MAX_MODEL_LINE_CHARS = 300;
const TRUNCATION_MARKER = "… summary truncated";

export interface ReturnSummaryTodoCounts {
	pending: number;
	in_progress?: number;
	completed: number;
}

export interface ReturnSummaryGoal {
	text?: string;
	phase: string;
	roundsStarted: number;
	maxGoalRounds: number;
	pauseReason?: string;
}

export interface ReturnSummaryState {
	model?: ModelSelection;
	thinking?: string;
	todoCounts?: ReturnSummaryTodoCounts;
	goal?: ReturnSummaryGoal;
	pendingQuestions?: number;
	draft?: boolean;
	attachmentsMissing?: number;
	attachmentsChanged?: number;
	authorizations?: number;
	backgroundRunning?: number;
	backgroundFinished?: number;
}

export interface ReturnSummaryCurrent extends ReturnSummaryState {
	sessionName?: string;
	goalArmed?: boolean;
}

export interface ReturnSummaryInput {
	label:
		| "resumed"
		| "forked"
		| "cloned"
		| "new"
		| "imported"
		| "switched"
		| "branch"
		| "reloaded"
		| "model"
		| "updated"
		| string;
	sessionId?: string;
	parentSessionId?: string;
	branchLeafId?: string | null;
	previous?: ReturnSummaryState;
	current?: ReturnSummaryCurrent;
	notes?: readonly string[];
	externalChange?: boolean;
}

export interface ReturnSummaryResult {
	lines: string[];
	changed: string[];
	attention: string[];
	pending: string[];
}

const TITLES: Record<string, string> = {
	resumed: "Resumed session",
	forked: "Forked session",
	cloned: "Cloned session",
	new: "New session",
	imported: "Imported session",
	switched: "Switched session",
	branch: "Navigated branch",
	reloaded: "Reloaded settings",
	model: "Updated model",
	updated: "Updated session",
};

interface NormalizedTodoCounts {
	pending: number;
	in_progress: number;
	completed: number;
	includeInProgress: boolean;
}

interface NormalizedGoal {
	text?: string;
	phase: string;
	roundsStarted: number;
	maxGoalRounds: number;
	pauseReason?: string;
}

interface LineEntry {
	text: string;
	section: "changed" | "pending" | "attention" | "notes";
	priority: number;
	displayRank: number;
	order: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function truncateChars(text: string, maxChars: number): string {
	const chars = Array.from(text);
	if (chars.length <= maxChars) return text;
	if (maxChars <= 1) return "…".slice(0, Math.max(0, maxChars));
	return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function redactAbsolutePaths(text: string): string {
	return text
		.replace(/(?:~[\\/]|[A-Za-z]:[\\/])[^\s"'`<>()[\]{}]+/g, "[path]")
		.replace(/(?<![\w.:/-])\/(?:[^\s"'`<>()[\]{}]+\/)+[^\s"'`<>()[\]{}]*/g, "[path]");
}

function redactCredentials(text: string): string {
	return text
		.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
		.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/g, "[redacted]")
		.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]")
		.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "[redacted]")
		.replace(/\b(?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*[^\s,;]+/gi, "[redacted]");
}

/** Strip ANSI/control characters, collapse whitespace, redact obvious local absolute paths and bound length. */
function sanitizeString(raw: string, maxChars: number, redactPaths = true): string {
	let text = raw
		.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (redactPaths) text = redactAbsolutePaths(text).replace(/\s+/g, " ").trim();
	text = redactCredentials(text);
	return truncateChars(text, maxChars);
}

function isAbsolutePathLike(value: string): boolean {
	return /^(?:~[\\/]|[A-Za-z]:[\\/]|[\\/])/.test(value);
}

/** Short alias for session ids / names / branch labels; never emits an absolute path. */
function cleanAlias(raw: unknown, maxChars: number): string {
	if (typeof raw !== "string") return "";
	let text = sanitizeString(raw, Math.max(maxChars * 2, maxChars), false);
	if (text.length === 0) return "";
	if (isAbsolutePathLike(text)) {
		const withoutTrailing = text.replace(/[\\/]+$/, "");
		const segments = withoutTrailing.split(/[\\/]/).filter((segment) => segment.length > 0);
		text = segments.length > 0 ? segments[segments.length - 1]! : "";
		if (text.length === 0) return "";
	} else {
		text = sanitizeString(redactAbsolutePaths(text), Math.max(maxChars * 2, maxChars), false);
	}
	return truncateChars(text, maxChars);
}

function toNonNegInt(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
	return Math.floor(value);
}

function normalizeTodoCounts(raw: unknown): NormalizedTodoCounts | undefined {
	if (!isPlainObject(raw)) return undefined;
	const pending = toNonNegInt(raw.pending);
	const completed = toNonNegInt(raw.completed);
	if (pending === undefined || completed === undefined) return undefined;
	const inProgress = raw.in_progress === undefined ? 0 : toNonNegInt(raw.in_progress);
	if (inProgress === undefined) return undefined;
	return {
		pending,
		in_progress: inProgress,
		completed,
		includeInProgress: raw.in_progress !== undefined || inProgress > 0,
	};
}

function formatTodoCounts(counts: NormalizedTodoCounts): string {
	const parts = [`${counts.pending} pending`];
	if (counts.includeInProgress) parts.push(`${counts.in_progress} in progress`);
	parts.push(`${counts.completed} completed`);
	return parts.join(", ");
}

function normalizeGoal(raw: unknown): NormalizedGoal | undefined {
	if (!isPlainObject(raw)) return undefined;
	if (typeof raw.phase !== "string") return undefined;
	const phase = sanitizeString(raw.phase, 40, false);
	if (phase.length === 0) return undefined;
	const roundsStarted = toNonNegInt(raw.roundsStarted);
	const maxGoalRounds = toNonNegInt(raw.maxGoalRounds);
	if (roundsStarted === undefined || maxGoalRounds === undefined) return undefined;
	const goal: NormalizedGoal = { phase, roundsStarted, maxGoalRounds };
	if (typeof raw.text === "string") {
		const text = sanitizeString(raw.text, 80);
		if (text.length > 0) goal.text = text;
	}
	if (typeof raw.pauseReason === "string") {
		const pauseReason = sanitizeString(raw.pauseReason, 160);
		if (pauseReason.length > 0) goal.pauseReason = pauseReason;
	}
	return goal;
}

function goalLabel(goal: NormalizedGoal): string {
	return goal.text !== undefined ? `Goal "${goal.text}"` : "Goal";
}

function modelDisplay(model: unknown): string | undefined {
	if (!isPlainObject(model)) return undefined;
	if (typeof model.provider !== "string" || typeof model.model !== "string") return undefined;
	const provider = sanitizeString(model.provider, 80);
	const id = sanitizeString(model.model, 100);
	if (provider.length === 0 || id.length === 0) return undefined;
	return `${provider}/${id}`;
}

function effectiveThinking(state: unknown, model: unknown): string | undefined {
	let raw: unknown;
	if (isPlainObject(state) && typeof state.thinking === "string" && state.thinking.trim().length > 0) {
		raw = state.thinking;
	} else if (isPlainObject(model) && typeof model.thinking === "string" && model.thinking.trim().length > 0) {
		raw = model.thinking;
	}
	if (typeof raw !== "string") return undefined;
	const cleaned = sanitizeString(raw, 60, false);
	return cleaned.length > 0 ? cleaned : undefined;
}

function titleForLabel(label: unknown): string {
	if (typeof label !== "string") return "Updated session";
	const normalized = label.trim().toLowerCase();
	if (Object.hasOwn(TITLES, normalized)) return TITLES[normalized]!;
	return "Updated session";
}

function buildIdentityLine(input: ReturnSummaryInput): string | undefined {
	const parts: string[] = [];
	const name = cleanAlias(input.current?.sessionName, 80);
	const sid = cleanAlias(input.sessionId, 48);
	if (name.length > 0 && sid.length > 0 && name !== sid) parts.push(`Session: ${name} (${sid})`);
	else if (name.length > 0) parts.push(`Session: ${name}`);
	else if (sid.length > 0) parts.push(`Session: ${sid}`);
	const parent = cleanAlias(input.parentSessionId, 40);
	if (parent.length > 0) parts.push(`Parent: ${parent}`);
	if (input.branchLeafId !== undefined) {
		if (input.branchLeafId === null) {
			parts.push("Branch: root");
		} else {
			const leaf = cleanAlias(input.branchLeafId, 40);
			if (leaf.length > 0) parts.push(`Branch: ${leaf}`);
		}
	}
	if (parts.length === 0) return undefined;
	return truncateChars(parts.join(" · "), MAX_IDENTITY_CHARS);
}

function addBounded(list: string[], text: string, maxChars = MAX_ITEM_CHARS): void {
	const cleaned = sanitizeString(text, maxChars);
	if (cleaned.length > 0) list.push(cleaned);
}

function joinLines(lines: readonly string[]): string {
	return lines.join("\n");
}

function planLines(
	headerLines: string[],
	changedItems: readonly string[],
	pendingItems: readonly string[],
	attentionItems: readonly string[],
	notesItems: readonly string[],
): { lines: string[]; selectedChanged: string[]; selectedPending: string[]; selectedAttention: string[] } {
	const entries: LineEntry[] = [];
	const addEntries = (
		items: readonly string[],
		section: LineEntry["section"],
		priority: number,
		displayRank: number,
	) => {
		for (const [order, text] of items.entries()) {
			entries.push({ text, section, priority, displayRank, order });
		}
	};
	// Display order: changed, pending, attention, notes. Selection priority favours
	// actionable pending/attention items when the summary must be bounded.
	addEntries(changedItems, "changed", 3, 0);
	addEntries(pendingItems, "pending", 1, 1);
	addEntries(attentionItems, "attention", 2, 2);
	addEntries(notesItems, "notes", 4, 3);

	const maxEntries = Math.max(0, MAX_RETURN_SUMMARY_LINES - headerLines.length);
	const allLineTexts = entries.map((entry) => entry.text);
	const allLines = [...headerLines, ...allLineTexts];
	const allFit = entries.length <= maxEntries && joinLines(allLines).length <= MAX_RETURN_SUMMARY_CHARS;

	let selected: LineEntry[];
	let markerNeeded = false;
	if (allFit) {
		selected = entries;
	} else {
		markerNeeded = true;
		const maxSelected = Math.max(0, maxEntries - 1);
		selected = [];
		const byPriority = [...entries].sort(
			(a, b) => a.priority - b.priority || a.displayRank - b.displayRank || a.order - b.order,
		);
		for (const entry of byPriority) {
			if (selected.length >= maxSelected) break;
			const candidateLines = [...headerLines, ...selected.map((item) => item.text), entry.text, TRUNCATION_MARKER];
			if (candidateLines.length > MAX_RETURN_SUMMARY_LINES) continue;
			if (joinLines(candidateLines).length > MAX_RETURN_SUMMARY_CHARS) continue;
			selected.push(entry);
		}
	}

	selected.sort((a, b) => a.displayRank - b.displayRank || a.order - b.order);
	const lines = [...headerLines, ...selected.map((entry) => entry.text), ...(markerNeeded ? [TRUNCATION_MARKER] : [])];
	while (lines.length > MAX_RETURN_SUMMARY_LINES && lines.length > 1) {
		lines.pop();
	}
	while (lines.length > 1 && joinLines(lines).length > MAX_RETURN_SUMMARY_CHARS) {
		lines.pop();
	}
	return {
		lines,
		selectedChanged: selected.filter((entry) => entry.section === "changed").map((entry) => entry.text),
		selectedPending: selected.filter((entry) => entry.section === "pending").map((entry) => entry.text),
		selectedAttention: selected.filter((entry) => entry.section === "attention").map((entry) => entry.text),
	};
}

export function buildSessionReturnSummary(input: ReturnSummaryInput): ReturnSummaryResult {
	if (!isPlainObject(input)) throw new Error("return summary input must be an object");
	const previous = input.previous;
	const current = input.current;
	const normalizedLabel = typeof input.label === "string" ? input.label.trim().toLowerCase() : "";

	const changedItems: string[] = [];
	const pendingItems: string[] = [];
	const attentionItems: string[] = [];
	const notesItems: string[] = [];
	const modelChangedItems: string[] = [];

	// ---- header: title, identity, current model / thinking ----
	const title = titleForLabel(input.label);
	const identityLine = buildIdentityLine(input);
	const prevModel = modelDisplay(previous?.model);
	const currModel = modelDisplay(current?.model);
	const prevThinking = effectiveThinking(previous, previous?.model);
	const currThinking = effectiveThinking(current, current?.model);
	const modelChanged = prevModel !== undefined && currModel !== undefined && prevModel !== currModel;
	const thinkingChanged = prevThinking !== undefined && currThinking !== undefined && prevThinking !== currThinking;
	let modelStatusLine: string | undefined;
	if (currModel !== undefined) {
		let body = modelChanged ? `${prevModel} → ${currModel}` : currModel;
		if (currThinking !== undefined) {
			body += thinkingChanged ? ` · thinking: ${prevThinking} → ${currThinking}` : ` · thinking: ${currThinking}`;
		}
		modelStatusLine = `Model: ${body}`;
	} else if (currThinking !== undefined) {
		const body = thinkingChanged ? `${prevThinking} → ${currThinking}` : currThinking;
		modelStatusLine = `Thinking: ${body}`;
	}
	const headerLines: string[] = [title];
	if (identityLine !== undefined) headerLines.push(identityLine);
	if (modelStatusLine !== undefined) headerLines.push(truncateChars(modelStatusLine, MAX_MODEL_LINE_CHARS));

	// Structured model/thinking change entries (represented visually by modelStatusLine).
	if (currModel !== undefined) {
		if (prevModel === undefined) {
			const entry =
				currThinking !== undefined ? `Model: ${currModel} · thinking: ${currThinking}` : `Model: ${currModel}`;
			addBounded(modelChangedItems, entry);
			if (prevThinking !== undefined && prevThinking !== currThinking) {
				addBounded(modelChangedItems, `Thinking: ${prevThinking} → ${currThinking ?? "(unset)"}`);
			}
		} else if (prevModel !== currModel) {
			addBounded(modelChangedItems, `Model: ${prevModel} → ${currModel}`);
			if (currThinking !== undefined && currThinking !== prevThinking) {
				addBounded(
					modelChangedItems,
					prevThinking === undefined ? `Thinking: ${currThinking}` : `Thinking: ${prevThinking} → ${currThinking}`,
				);
			}
		} else if (currThinking !== undefined && currThinking !== prevThinking) {
			addBounded(
				modelChangedItems,
				prevThinking === undefined ? `Thinking: ${currThinking}` : `Thinking: ${prevThinking} → ${currThinking}`,
			);
		}
	} else if (currThinking !== undefined && currThinking !== prevThinking) {
		addBounded(
			modelChangedItems,
			prevThinking === undefined ? `Thinking: ${currThinking}` : `Thinking: ${prevThinking} → ${currThinking}`,
		);
	}

	// ---- todo counts ----
	const prevTodo = normalizeTodoCounts(previous?.todoCounts);
	const currTodo = normalizeTodoCounts(current?.todoCounts);
	if (currTodo !== undefined) {
		if (prevTodo !== undefined) {
			const different =
				prevTodo.pending !== currTodo.pending ||
				prevTodo.in_progress !== currTodo.in_progress ||
				prevTodo.completed !== currTodo.completed;
			if (different) {
				addBounded(changedItems, `Todo: ${formatTodoCounts(prevTodo)} → ${formatTodoCounts(currTodo)}`);
			}
		} else if (currTodo.pending > 0 || currTodo.in_progress > 0 || currTodo.completed > 0) {
			addBounded(changedItems, `Todo: ${formatTodoCounts(currTodo)}`);
		}
	}

	// ---- goal changes ----
	const prevGoal = normalizeGoal(previous?.goal);
	const currGoal = normalizeGoal(current?.goal);
	if (currGoal !== undefined && prevGoal !== undefined) {
		const diffs: string[] = [];
		if (prevGoal.phase !== currGoal.phase) diffs.push(`phase ${prevGoal.phase} → ${currGoal.phase}`);
		if (prevGoal.roundsStarted !== currGoal.roundsStarted || prevGoal.maxGoalRounds !== currGoal.maxGoalRounds) {
			diffs.push(
				`rounds ${prevGoal.roundsStarted}/${prevGoal.maxGoalRounds} → ${currGoal.roundsStarted}/${currGoal.maxGoalRounds}`,
			);
		}
		const prevPause = prevGoal.pauseReason ?? "none";
		const currPause = currGoal.pauseReason ?? "none";
		if (prevPause !== currPause) diffs.push(`pauseReason ${prevPause} → ${currPause}`);
		if (diffs.length > 0) addBounded(changedItems, `${goalLabel(currGoal)}: ${diffs.join("; ")}`);
	} else if (currGoal !== undefined && prevGoal === undefined) {
		const pausePart = currGoal.pauseReason !== undefined ? `, pauseReason: ${currGoal.pauseReason}` : "";
		addBounded(
			changedItems,
			`${goalLabel(currGoal)}: phase ${currGoal.phase}, rounds ${currGoal.roundsStarted}/${currGoal.maxGoalRounds}${pausePart}`,
		);
	} else if (prevGoal !== undefined && currGoal === undefined) {
		addBounded(changedItems, `Goal: cleared (was ${prevGoal.phase})`);
	}

	// ---- pending questions ----
	const prevQuestions = toNonNegInt(previous?.pendingQuestions);
	const currQuestions = toNonNegInt(current?.pendingQuestions);
	if (currQuestions !== undefined) {
		if (prevQuestions !== undefined) {
			if (prevQuestions !== currQuestions) {
				addBounded(changedItems, `Pending questions (待答): ${prevQuestions} → ${currQuestions}`);
			}
		} else if (currQuestions > 0) {
			addBounded(changedItems, `Pending questions (待答): ${currQuestions}`);
		}
		if (currQuestions > 0) {
			addBounded(
				pendingItems,
				`待答: ${currQuestions} pending/deferred question(s) await your confirmation; the question panel is not opened automatically, and older answers do not authorize actions.`,
			);
		}
	}

	// ---- draft ----
	const prevDraft = typeof previous?.draft === "boolean" ? previous.draft : undefined;
	const currDraft = typeof current?.draft === "boolean" ? current.draft : undefined;
	if (currDraft !== undefined) {
		if (prevDraft !== undefined) {
			if (prevDraft !== currDraft) {
				addBounded(
					changedItems,
					`Draft: ${prevDraft ? "unsent draft present" : "no draft"} → ${currDraft ? "unsent draft present" : "no draft"}`,
				);
			}
		} else if (currDraft) {
			addBounded(changedItems, "Draft: unsent draft present");
		}
	}

	// ---- missing attachments ----
	const prevMissing = toNonNegInt(previous?.attachmentsMissing);
	const currMissing = toNonNegInt(current?.attachmentsMissing);
	if (currMissing !== undefined) {
		if (prevMissing !== undefined) {
			if (prevMissing !== currMissing)
				addBounded(changedItems, `Missing attachments: ${prevMissing} → ${currMissing}`);
		} else if (currMissing > 0) {
			addBounded(changedItems, `Missing attachments: ${currMissing}`);
		}
		if (currMissing > 0) {
			addBounded(
				attentionItems,
				`Missing attachments: ${currMissing} draft attachment(s) are missing; verify before sending (no silent drop or replacement).`,
			);
		}
	}

	// ---- changed attachments ----
	const prevChanged = toNonNegInt(previous?.attachmentsChanged);
	const currChanged = toNonNegInt(current?.attachmentsChanged);
	if (currChanged !== undefined) {
		if (prevChanged !== undefined) {
			if (prevChanged !== currChanged)
				addBounded(changedItems, `Changed attachments: ${prevChanged} → ${currChanged}`);
		} else if (currChanged > 0) {
			addBounded(changedItems, `Changed attachments: ${currChanged}`);
		}
		if (currChanged > 0) {
			addBounded(
				attentionItems,
				`Changed attachments: ${currChanged} draft attachment(s) changed since saved or were not verified; verify before sending (no silent replacement).`,
			);
		}
	}

	// ---- authorizations ----
	const prevAuthorizations = toNonNegInt(previous?.authorizations);
	const currAuthorizations = toNonNegInt(current?.authorizations);
	if (currAuthorizations !== undefined) {
		if (prevAuthorizations !== undefined) {
			if (prevAuthorizations !== currAuthorizations) {
				addBounded(changedItems, `Authorizations: ${prevAuthorizations} → ${currAuthorizations}`);
			}
		} else if (currAuthorizations > 0) {
			addBounded(changedItems, `Authorizations: ${currAuthorizations}`);
		}
	}

	// ---- background tasks ----
	const prevRunning = toNonNegInt(previous?.backgroundRunning);
	const currRunning = toNonNegInt(current?.backgroundRunning);
	const prevFinished = toNonNegInt(previous?.backgroundFinished);
	const currFinished = toNonNegInt(current?.backgroundFinished);
	if (currRunning !== undefined) {
		if (prevRunning !== undefined) {
			if (prevRunning !== currRunning) changedItems.push(`Background running: ${prevRunning} → ${currRunning}`);
		} else if (currRunning > 0) {
			changedItems.push(`Background running: ${currRunning}`);
		}
	}
	if (currFinished !== undefined) {
		if (prevFinished !== undefined) {
			if (prevFinished !== currFinished) changedItems.push(`Background finished: ${prevFinished} → ${currFinished}`);
		} else if (currFinished > 0) {
			changedItems.push(`Background finished: ${currFinished}`);
		}
	}
	const effectiveCurrRunning = currRunning ?? 0;
	const effectivePrevRunning = prevRunning ?? 0;
	if (effectiveCurrRunning > 0) {
		addBounded(
			attentionItems,
			`Background: ${effectiveCurrRunning} running task(s); switch back to the original session to view or control them (tasks keep running across switches).`,
		);
	}
	if (effectivePrevRunning > 0 && effectivePrevRunning !== effectiveCurrRunning) {
		addBounded(
			attentionItems,
			`Background: ${effectivePrevRunning} task(s) were running in the previous session; switch back to the original session to view or control them.`,
		);
	}

	// ---- goal attention: paused / active+disarmed / budget exhausted ----
	if (currGoal !== undefined) {
		const label = goalLabel(currGoal);
		const budget = `rounds ${currGoal.roundsStarted}/${currGoal.maxGoalRounds}, remaining ${Math.max(
			0,
			currGoal.maxGoalRounds - currGoal.roundsStarted,
		)}`;
		const pauseReason = currGoal.pauseReason ?? "none";
		if (currGoal.phase === "active" && current?.goalArmed === false) {
			addBounded(
				pendingItems,
				`${label}: active but disarmed after reopening/switching; automatic rounds are paused - explicitly resume the goal to continue (pause reason: ${pauseReason}; ${budget}).`,
			);
		} else if (currGoal.phase === "paused") {
			addBounded(
				pendingItems,
				`${label}: paused (pause reason: ${pauseReason}); automatic rounds stay paused until you explicitly resume it (${budget}).`,
			);
		}
		if (
			currGoal.phase !== "complete" &&
			currGoal.maxGoalRounds > 0 &&
			currGoal.roundsStarted >= currGoal.maxGoalRounds
		) {
			addBounded(
				pendingItems,
				`${label}: goal budget exhausted (${currGoal.roundsStarted}/${currGoal.maxGoalRounds} rounds; remaining ${Math.max(
					0,
					currGoal.maxGoalRounds - currGoal.roundsStarted,
				)}); adjust max_goal_rounds to continue.`,
			);
		}
	}

	// ---- attention: external change, fork/clone/import no-inherit ----
	if (input.externalChange === true) {
		addBounded(
			attentionItems,
			"Session file changed externally; verify or reopen the session before relying on it (no content was rewritten).",
		);
	}
	if (normalizedLabel === "forked") {
		addBounded(
			attentionItems,
			"Forked session: drafts, pending questions, and authorizations are not inherited from the parent session.",
		);
	} else if (normalizedLabel === "cloned") {
		addBounded(
			attentionItems,
			"Cloned session: drafts, pending questions, and authorizations are not inherited from the parent session.",
		);
	} else if (normalizedLabel === "imported") {
		addBounded(
			attentionItems,
			"Imported session: drafts, pending questions, and authorizations are not inherited from the parent session.",
		);
	}

	// ---- notes ----
	if (Array.isArray(input.notes)) {
		for (const note of input.notes) {
			if (typeof note !== "string") continue;
			const cleaned = sanitizeString(note, MAX_NOTE_CHARS);
			if (cleaned.length > 0) notesItems.push(cleaned);
		}
	}

	// External-change and no-inherit notices should appear before state-derived
	// attention items; reorder just those two if they were appended last.
	const externalOrInherit = attentionItems.filter(
		(item) => item.startsWith("Session file changed externally") || /session: drafts, pending questions/.test(item),
	);
	const otherAttention = attentionItems.filter(
		(item) => !item.startsWith("Session file changed externally") && !/session: drafts, pending questions/.test(item),
	);
	const orderedAttention = [...externalOrInherit, ...otherAttention];

	const planned = planLines(headerLines, changedItems, pendingItems, orderedAttention, notesItems);
	return {
		lines: planned.lines,
		changed: [...modelChangedItems, ...planned.selectedChanged],
		attention: planned.selectedAttention,
		pending: planned.selectedPending,
	};
}

export function formatSessionReturnSummary(result: ReturnSummaryResult): string {
	if (!isPlainObject(result)) throw new Error("return summary result must be an object");
	const lines = Array.isArray(result.lines) ? result.lines : [];
	return lines.join("\n");
}
