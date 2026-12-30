/**
 * Metadata-only audit entries.
 *
 * Appends a session custom entry via the runtime SessionPort; never writes file
 * contents, credentials, or full command text (command digest only when
 * supplied). Failure to audit never changes the permission decision.
 */

export interface AuditInput {
	timestamp?: string;
	sessionId?: string;
	toolCallId?: string;
	tool?: string;
	action?: string;
	decision?: string;
	/** Optional lifecycle event label (e.g. placeholder-create, execution-error). */
	event?: string;
	optionId?: string;
	note?: string;
	otherReply?: string;
	code?: string;
	targets?: Array<{ path: string; kind: string; raw?: string; recursive?: boolean }>;
	commandDigest?: string;
	reasonCode?: string;
}

const MAX_TEXT = 2000;

function clampText(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…[truncated]` : value;
}

export function buildAuditRecord(input: AuditInput): Record<string, unknown> {
	const record: Record<string, unknown> = {
		timestamp: input.timestamp ?? new Date().toISOString(),
		sessionId: input.sessionId ?? "unknown",
		toolCallId: input.toolCallId,
		tool: input.tool,
		action: input.action,
		decision: input.decision,
		event: input.event,
		optionId: input.optionId,
		code: input.code ?? input.reasonCode,
		targets: (input.targets ?? []).map((t) => ({
			path: t.path,
			kind: t.kind,
			...(t.raw !== undefined ? { raw: t.raw.slice(0, 500) } : {}),
			...(t.recursive !== undefined ? { recursive: t.recursive } : {}),
		})),
	};
	const note = clampText(input.note);
	if (note !== undefined) record.note = note;
	const otherReply = clampText(input.otherReply);
	if (otherReply !== undefined) record.otherReply = otherReply;
	if (input.commandDigest) record.commandDigest = input.commandDigest;
	for (const key of Object.keys(record)) {
		if (record[key] === undefined) delete record[key];
	}
	return record;
}

export interface AuditSessionSink {
	appendCustomEntry(customType: string, data?: unknown): unknown;
}

export function appendAudit(session: AuditSessionSink | undefined, input: AuditInput): void {
	try {
		if (!session || typeof session.appendCustomEntry !== "function") return;
		session.appendCustomEntry("permission", buildAuditRecord(input));
	} catch {
		// Best-effort audit must never turn a deny into an allow or vice versa.
	}
}
