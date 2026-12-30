// Shared result-record normalization rules (R1).
// One source of truth used by the engine preview/apply path (and therefore by
// the host tool path): the raw `type` + `outcome` combination is validated
// before any compatibility mapping. Legacy records are handled only on read
// (see records/index.ts parseResultRecord) and are never rewritten.

import { WorkflowOperationError } from "../contracts/ports.ts";

export const RESULT_OUTCOMES = ["positive", "negative", "inconclusive", "conditional"] as const;

export type ResultOutcome = (typeof RESULT_OUTCOMES)[number];

export type ResultRecordKind = "result" | "negative";

export interface NormalizedResultDirection {
	readonly kind: ResultRecordKind;
	readonly outcome: ResultOutcome;
	/** True when the caller omitted outcome and the new default (inconclusive) was applied. */
	readonly defaultedToInconclusive: boolean;
}

export function normalizeResultDirection(rawType: unknown, rawOutcome: unknown): NormalizedResultDirection {
	if (rawType !== "result" && rawType !== "negative") {
		throw new WorkflowOperationError("INVALID_INPUT", "record type must be result or negative");
	}
	const provided = rawOutcome !== undefined && rawOutcome !== null;
	if (!provided) {
		if (rawType === "negative") {
			return { kind: "negative", outcome: "negative", defaultedToInconclusive: false };
		}
		// R1: a result without an explicit outcome must not be promoted to positive.
		return { kind: "result", outcome: "inconclusive", defaultedToInconclusive: true };
	}
	if (typeof rawOutcome !== "string" || !(RESULT_OUTCOMES as readonly string[]).includes(rawOutcome)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`outcome must be one of ${RESULT_OUTCOMES.join("|")} (got ${JSON.stringify(rawOutcome)})`,
		);
	}
	const outcome = rawOutcome as ResultOutcome;
	if (rawType === "negative") {
		if (outcome !== "negative") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`negative result cannot have outcome=${outcome}: type=negative requires outcome=negative (or omit outcome); use type=result for ${outcome}`,
			);
		}
		return { kind: "negative", outcome: "negative", defaultedToInconclusive: false };
	}
	// type=result: preserve explicit legal outcomes; keep the legacy result+negative
	// compatibility mapping with negative semantics.
	if (outcome === "negative") {
		return { kind: "negative", outcome: "negative", defaultedToInconclusive: false };
	}
	return { kind: "result", outcome, defaultedToInconclusive: false };
}
