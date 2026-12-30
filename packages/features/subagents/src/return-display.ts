// Display-only helpers from the common Pi transcript renderer. Acceptance
// always uses the unchanged worker output, never this presentation.
export function isReturnFailure(status: string | undefined, verdict: string | undefined): boolean {
	const s = String(status ?? "")
		.trim()
		.toLowerCase();
	const v = String(verdict ?? "")
		.trim()
		.toLowerCase();
	const failure = new Set(["fail", "failed", "error", "aborted", "needs_revision", "cancelled", "interrupted"]);
	return failure.has(s) || failure.has(v);
}

export function returnEnvelopeSummary(env: Record<string, unknown>): {
	status: string;
	detail: string;
	failed: boolean;
} {
	const value = (key: string) =>
		typeof env[key] === "string"
			? String(env[key])
					.replace(/[\p{Cc}\p{Cf}]/gu, " ")
					.slice(0, 80)
			: "";
	const verdict = value("verdict");
	const status = value("status") || (verdict.toLowerCase() === "fail" ? "failed" : "completed");
	const detail = [status, value("task_mode"), verdict].filter(Boolean).join(" · ");
	return { status, detail, failed: isReturnFailure(status, verdict) };
}

/** Display-only split of a subagent return envelope from the surrounding prose. */
export function extractReturnEnvelope(text: string): { envelope?: Record<string, unknown>; prose: string } {
	const source = String(text ?? "");
	// Acceptance also permits a direct return object. Do not fold arbitrary JSON examples.
	const direct = (value: unknown) => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return;
		const row = value as Record<string, unknown>;
		if (
			(row.task_mode === "artifact" || row.task_mode === "evidence") &&
			typeof row.status === "string" &&
			typeof row.verdict === "string"
		)
			return row;
	};
	if (source.trimStart().startsWith("{") && source.trimEnd().endsWith("}")) {
		try {
			const envelope = direct(JSON.parse(source));
			if (envelope) return { envelope, prose: "" };
		} catch {
			/* Prose followed by a return block is also allowed. */
		}
	}
	const fenceRe = /```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/gi;
	for (let match = fenceRe.exec(source); match !== null; match = fenceRe.exec(source)) {
		const candidate = match[1]?.trim();
		if (!candidate) continue;
		try {
			const parsed = JSON.parse(candidate);
			const envelope = parsed?.physgo_return ?? direct(parsed);
			if (envelope && typeof envelope === "object" && !Array.isArray(envelope)) {
				const prose = (source.slice(0, match.index) + source.slice(match.index + match[0].length))
					.replace(/\n{3,}/g, "\n\n")
					.trim();
				return { envelope: envelope as Record<string, unknown>, prose };
			}
		} catch {
			// Try the next candidate.
		}
	}
	// Bare JSON object with a physgo_return envelope (no code fence).
	const marker = source.indexOf('"physgo_return"');
	if (marker >= 0) {
		const start = source.lastIndexOf("{", marker);
		if (start >= 0) {
			let depth = 0;
			let inString = false;
			let escaped = false;
			for (let i = start; i < source.length; i++) {
				const ch = source[i];
				if (inString) {
					if (escaped) escaped = false;
					else if (ch === "\\") escaped = true;
					else if (ch === '"') inString = false;
					continue;
				}
				if (ch === '"') inString = true;
				else if (ch === "{") depth++;
				else if (ch === "}") {
					depth--;
					if (depth === 0) {
						try {
							const parsed = JSON.parse(source.slice(start, i + 1));
							const envelope =
								parsed && typeof parsed === "object"
									? (parsed as Record<string, unknown>).physgo_return
									: undefined;
							if (envelope && typeof envelope === "object" && !Array.isArray(envelope)) {
								return {
									envelope: envelope as Record<string, unknown>,
									prose: (source.slice(0, start) + source.slice(i + 1)).replace(/\n{3,}/g, "\n\n").trim(),
								};
							}
						} catch {
							// Not a valid envelope; leave text untouched.
						}
						break;
					}
				}
			}
		}
	}
	return { prose: source };
}
