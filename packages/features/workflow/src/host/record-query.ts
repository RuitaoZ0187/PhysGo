import { WorkflowOperationError } from "../engine/contracts/ports.ts";

export const recordQueryParameters = {
	resultId: { type: "string", description: "result_show: exact result id. Omit to list results." },
	term: { type: "string", description: "result_search: nonempty single-line search term (up to 200 characters)." },
	since: { type: "string", description: "deficiency_report: inclusive calendar date YYYY-MM-DD." },
} as const;
function invalid(message: string): never {
	throw new WorkflowOperationError("INVALID_INPUT", message);
}
export function searchTerm(value: unknown) {
	if (typeof value !== "string" || !value.trim() || value.trim().length > 200 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value))
		invalid("Expected a single-line search term of 1 to 200 characters");
	return value.trim();
}
export function isDay(day: string) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith("0000")) return false;
	const date = new Date(day);
	return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === day;
}
export function sinceDay(value: unknown) {
	if (value === undefined) return null;
	if (typeof value !== "string" || !isDay(value)) invalid("since must be a valid date (YYYY-MM-DD)");
	return value;
}
