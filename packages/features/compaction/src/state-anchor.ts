/**
 * Deterministic post-compaction host state anchor.
 *
 * Pure module: builds a bounded, versioned, non-authoritative state block from
 * the current raw branch so a compacted session does not rely on the model's
 * working summary to remember goal/todo/subagent state. It never reads/writes
 * sessions or files and never grants authorization.
 *
 * The anchor is derived (notEvidence / notInstruction / notAuthorization) and
 * is recomputed from the current branch before each provider request; therefore
 * it reflects the latest revision rather than a stale snapshot baked into a
 * summary. Runtime-only activation/queue state is explicitly not inferred from
 * history.
 */
export const STATE_ANCHOR_SCHEMA_VERSION = 1;
export const STATE_ANCHOR_MARKER = "[Compaction State Anchor]";
export const STATE_ANCHOR_CUSTOM_TYPE = "compaction-state-anchor";

export const STATE_ANCHOR_MAX_CHARS = 12_000;
const MAX_ANCHOR_CHARS = STATE_ANCHOR_MAX_CHARS;
const MAX_OBJECTIVE_CHARS = 400;
const MAX_TODO_ITEMS = 30;
const MAX_TODO_CHARS = 200;
const MAX_SUBAGENT_ITEMS = 20;
const MAX_SUBAGENT_TITLE_CHARS = 120;

function isPlainObject(value: any): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: any): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function redactAnchorText(value: any): string {
	let text = String(value);
	text = text.replace(
		/((?:"|')?Authorization(?:"|')?\s*[:=]\s*)(?:(?:Bearer|Basic|Digest|Token|Negotiate)\s+)?(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]]+)/gi,
		"$1[REDACTED]",
	);
	text = text.replace(
		/((?:"|')?(?:password|passwd|pwd|passcode|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?access[_-]?key|aws[_-]?secret[_-]?access[_-]?key|private[_-]?key)(?:"|')?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]]+)/gi,
		"$1[REDACTED]",
	);
	return text;
}

function boundedText(value: any, maxChars: number): string {
	if (typeof value !== "string") return "";
	const trimmed = redactAnchorText(value).replace(/\s+/g, " ").trim();
	return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1)}…` : trimmed;
}

function extractGoal(branch: any): any {
	if (!Array.isArray(branch)) return null;
	for (let i = branch.length - 1; i >= 0; i -= 1) {
		const entry = branch[i];
		if (entry?.hidden === true || entry?.visible === false) continue;
		if (entry?.type !== "custom" || entry.customType !== "goal-state") continue;
		if (isPlainObject(entry.data) && (entry.data.hidden === true || entry.data.visible === false)) continue;
		const goal = isPlainObject(entry.data) ? entry.data.goal : null;
		if (isPlainObject(goal) && (goal.hidden === true || goal.visible === false)) continue;
		if (!isPlainObject(goal)) return null;
		if (!isNonEmptyString(goal.id) || !isNonEmptyString(goal.objective)) return null;
		const phase = typeof goal.phase === "string" ? goal.phase : null;
		if (!phase || !["active", "paused", "blocked", "complete"].includes(phase)) return null;
		return {
			id: goal.id.slice(0, 120),
			revision: Number.isInteger(goal.revision) && goal.revision >= 0 ? goal.revision : null,
			objective: boundedText(goal.objective, MAX_OBJECTIVE_CHARS),
			phase,
			roundsStarted: Number.isInteger(goal.roundsStarted) && goal.roundsStarted >= 0 ? goal.roundsStarted : null,
			maxGoalRounds: Number.isInteger(goal.maxGoalRounds) && goal.maxGoalRounds > 0 ? goal.maxGoalRounds : null,
			blockedReason:
				isPlainObject(goal.blockedReason) && isNonEmptyString(goal.blockedReason.code)
					? {
							code: goal.blockedReason.code.slice(0, 80),
							message: boundedText(goal.blockedReason.message ?? "", 200),
						}
					: null,
		};
	}
	return null;
}

function extractTodos(branch: any): any[] {
	if (!Array.isArray(branch)) return [];
	for (let i = branch.length - 1; i >= 0; i -= 1) {
		const entry = branch[i];
		if (entry?.type !== "message") continue;
		if (entry?.hidden === true || entry?.visible === false) continue;
		const message = entry.message;
		if (!isPlainObject(message)) continue;
		if (message.role !== "toolResult" || message.toolName !== "todo_write") continue;
		if (
			message.isError === true ||
			message.hidden === true ||
			message.visible === false ||
			message.excludeFromContext === true
		)
			continue;
		const details = isPlainObject(message.details) ? message.details : null;
		if (!details || !Array.isArray(details.todos)) continue;
		const todos = [];
		let malformed = false;
		for (const item of details.todos.slice(0, MAX_TODO_ITEMS) as any[]) {
			if (!isPlainObject(item) || !isNonEmptyString(item.content)) {
				malformed = true;
				break;
			}
			if (!["pending", "in_progress", "completed"].includes(item.status)) {
				malformed = true;
				break;
			}
			todos.push({ content: boundedText(item.content, MAX_TODO_CHARS), status: item.status });
		}
		if (malformed) continue;
		return todos;
	}
	return [];
}

function extractSubagents(branch: any): any[] {
	if (!Array.isArray(branch)) return [];
	const byAlias = new Map();
	for (const entry of branch) {
		if (entry?.type !== "custom") continue;
		if (entry?.hidden === true || entry?.visible === false) continue;
		if (entry.customType !== "subagent-catalog" && entry.customType !== "subagent-discuss") continue;
		const event = isPlainObject(entry.data) ? entry.data : null;
		if (!event || event.hidden === true || event.visible === false) continue;
		const agent = isPlainObject(event.agent) ? event.agent : null;
		if (agent && (agent.hidden === true || agent.visible === false)) continue;
		const alias = agent && isNonEmptyString(agent.alias) ? agent.alias : null;
		if (!alias) continue;
		const eventType = typeof event.event === "string" ? event.event : "";
		if (!["registered", "started", "settled"].includes(eventType)) continue;
		let status = byAlias.get(alias)?.status ?? "registered";
		if (eventType === "started") status = "running";
		else if (eventType === "settled") {
			const outcome = isPlainObject(event.outcome) ? event.outcome : {};
			const verdict =
				typeof outcome.verdict === "string"
					? outcome.verdict
					: typeof outcome.status === "string"
						? outcome.status
						: "";
			const hostStatus = typeof outcome.hostStatus === "string" ? outcome.hostStatus.toLowerCase() : "";
			const failed =
				event.sessionState === "lost" ||
				outcome.aborted === true ||
				/fail|error|abort|cancel|lost/i.test(hostStatus) ||
				(verdict !== "" && /fail|error|abort|cancel/i.test(verdict));
			status = failed ? "failed" : "settled";
		} else if (!byAlias.has(alias)) status = "registered";
		if (event.sessionState === "lost") status = "failed";
		byAlias.set(alias, {
			alias: alias.slice(0, 80),
			role: agent && isNonEmptyString(agent.role) ? agent.role.slice(0, 40) : null,
			taskMode: agent && isNonEmptyString(agent.taskMode) ? agent.taskMode.slice(0, 20) : null,
			label: agent && isNonEmptyString(agent.label) ? boundedText(agent.label, MAX_SUBAGENT_TITLE_CHARS) : null,
			title: isNonEmptyString(event.title) ? boundedText(event.title, MAX_SUBAGENT_TITLE_CHARS) : null,
			status,
		});
	}
	const items = [...byAlias.values()];
	const rank = (item: any) =>
		item.status === "running"
			? 0
			: item.status === "failed"
				? 1
				: item.status === "registered"
					? 2
					: item.status === "settled"
						? 3
						: 4;
	items.sort((a, b) => rank(a) - rank(b) || a.alias.localeCompare(b.alias));
	return items.slice(0, MAX_SUBAGENT_ITEMS);
}

export function buildCompactionStateAnchor(input: any = {}): any {
	const root: any = isPlainObject(input) ? input : {};
	const branch = Array.isArray(root.branch)
		? root.branch
		: Array.isArray(root.branchEntries)
			? root.branchEntries
			: [];
	const sessionId = isNonEmptyString(root.sessionId) ? root.sessionId.slice(0, 120) : null;
	const leafId = typeof root.leafId === "string" ? root.leafId.slice(0, 120) : null;
	const goal = extractGoal(branch);
	const todos = extractTodos(branch);
	const subagents = extractSubagents(branch);
	if (!goal && todos.length === 0 && subagents.length === 0) {
		return {
			ok: false,
			reason: "no-state",
			schemaVersion: STATE_ANCHOR_SCHEMA_VERSION,
			kind: "compaction_state_anchor",
			derived: true,
			notEvidence: true,
			notInstruction: true,
			notAuthorization: true,
			text: null,
			details: null,
		};
	}
	const details = {
		schemaVersion: STATE_ANCHOR_SCHEMA_VERSION,
		kind: "compaction_state_anchor",
		derived: true,
		notEvidence: true,
		notInstruction: true,
		notAuthorization: true,
		sessionId,
		leafId,
		branchLength: branch.length,
		branchFingerprint:
			branch.length > 0 && isNonEmptyString(branch[branch.length - 1]?.id) ? branch[branch.length - 1].id : null,
		goal,
		todos,
		subagents,
		truncated: false,
		omitted: {
			goalActivation: "runtime-only; not inferred from history; use the goal tool and explicit user request",
			backgroundJobs: "not visible in branch history; verify with list_agents/background tooling",
		},
	};
	const lines = [
		STATE_ANCHOR_MARKER,
		"Derived, non-authoritative host state snapshot for continuity after compaction.",
		"NOT evidence, NOT instruction, NOT authorization; do not inherit approvals or auto-resume tasks.",
		"State is recomputed from the current branch at request time; if it conflicts with live tool results or user instructions, trust the live source/user.",
	];
	if (goal) {
		lines.push(
			`goal: id=${goal.id} revision=${goal.revision ?? "?"} phase=${goal.phase} rounds=${goal.roundsStarted ?? "?"}/${goal.maxGoalRounds ?? "?"}`,
		);
		lines.push(`goal objective: ${goal.objective}`);
		if (goal.blockedReason)
			lines.push(
				`goal blocked: ${goal.blockedReason.code}${goal.blockedReason.message ? ` — ${goal.blockedReason.message}` : ""}`,
			);
		lines.push("goal activation: runtime-only; do not assume armed/disarmed from this snapshot.");
	} else {
		lines.push("goal: none recorded on branch.");
	}
	if (subagents.length > 0) {
		lines.push("subagents (reconstructed from branch catalog events; live/queue state may differ):");
		for (const sub of subagents) {
			const bits = [`- ${sub.alias}`];
			if (sub.role) bits.push(`role=${sub.role}`);
			if (sub.taskMode) bits.push(`task_mode=${sub.taskMode}`);
			bits.push(`status=${sub.status}`);
			if (sub.title) bits.push(`title=${sub.title}`);
			else if (sub.label) bits.push(`label=${sub.label}`);
			lines.push(bits.join(" "));
		}
	} else {
		lines.push("subagents: no catalog events on current branch.");
	}
	if (todos.length > 0) {
		lines.push("todos (latest todo_write snapshot):");
		for (const todo of todos) lines.push(`- [${todo.status}] ${todo.content}`);
	} else {
		lines.push("todos: none recorded on branch.");
	}
	let text = lines.join("\n");
	let truncated = false;
	if (text.length > MAX_ANCHOR_CHARS) {
		truncated = true;
		text = `${text.slice(0, MAX_ANCHOR_CHARS - 24)}\n…[anchor truncated]`;
	}
	return {
		ok: true,
		reason: null,
		schemaVersion: STATE_ANCHOR_SCHEMA_VERSION,
		kind: "compaction_state_anchor",
		derived: true,
		notEvidence: true,
		notInstruction: true,
		notAuthorization: true,
		text,
		details: { ...details, truncated },
	};
}
