/**
 * Pure normalization of engine `physgo health` output for read-only views.
 * No Pi/fs/network/write.
 */

export const HEALTH_SCHEMA_VERSION = 1;
const MAX_ITEMS = 100;
const MAX_DETAIL = 300;

function isRecord(v: unknown): v is Record<string, any> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}
function asString(v: unknown): string | undefined {
	return typeof v === "string" && v.length > 0 ? v : undefined;
}
function bounded(v: unknown, max = MAX_DETAIL): string {
	if (typeof v !== "string") return "";
	const clean = v.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function buildHealthView(raw: unknown) {
	const value = isRecord(raw) ? raw : {};
	const checks = Array.isArray(value.checks)
		? value.checks.slice(0, MAX_ITEMS).map((c: any) => ({
				check: bounded(asString(c?.check) ?? "unknown", 120),
				ok: c?.ok === true,
				detail: bounded(c?.detail ?? "", 200),
			}))
		: [];
	const reportItems = Array.isArray(value.report_items)
		? value.report_items.slice(0, MAX_ITEMS).map((r: any) => ({
				check: bounded(asString(r?.check) ?? "report", 80),
				detail: bounded(r?.detail ?? "", 300),
				evidence: Array.isArray(r?.evidence)
					? r.evidence
							.filter((e: unknown) => typeof e === "string")
							.slice(0, 5)
							.map((e: unknown) => bounded(e, 200))
					: [],
			}))
		: [];
	const routing = Array.isArray(value.routing)
		? value.routing.slice(0, 50).map((r: any) => ({
				kind: bounded(asString(r?.kind) ?? "unknown", 40),
				route: bounded(asString(r?.route) ?? "unknown", 40),
				target: bounded(asString(r?.target) ?? "", 120),
				owner: bounded(asString(r?.owner) ?? "", 40),
				items: Array.isArray(r?.items) ? r.items.length : 0,
				nextStep: bounded(asString(r?.next_step) ?? "", 200),
			}))
		: [];
	const failedChecks = checks.filter((c: { ok: boolean }) => c.ok !== true);
	return {
		schemaVersion: HEALTH_SCHEMA_VERSION,
		kind: "health_view",
		readOnly: true,
		valid: value.valid === true,
		mode: asString(value.mode) ?? null,
		checks,
		failedChecks,
		reportItems,
		routing,
		summary: {
			checksTotal: checks.length,
			checksOk: checks.length - failedChecks.length,
			checksFailed: failedChecks.length,
			reportItems: reportItems.length,
			routing: routing.length,
		},
	};
}
