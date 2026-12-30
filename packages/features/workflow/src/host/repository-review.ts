import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { existsSync } from "../engine/files.ts";
import { canonicalJson, isPlainObject } from "./contract.ts";
import { validateCoverage } from "./repository-coverage.ts";
import { document, objectFile } from "./repository-plan.ts";
import { closePayloadHash, contentReviewInputsHash } from "./repository-scope.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

type Row = Record<string, unknown>;
function check(value: unknown, message: string): asserts value {
	if (!value) throw new Error(`Invalid content review: ${message}`);
}
function line(value: unknown, limit: number, empty = false): string {
	check(typeof value === "string" && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value), "single-line text required");
	const result = value.trim();
	check(result.length <= limit && (empty || result.length > 0), "text length");
	return result;
}
function closed(value: unknown, allowed: readonly string[]): asserts value is Row {
	check(
		isPlainObject(value) && Object.keys(value).every((k) => allowed.includes(k)),
		"unknown field or invalid object",
	);
}
function validateStatus(row: Row) {
	const findings = row.findings as Row[] | undefined;
	const exemptions = row.exemptions as Row[] | undefined;
	const ids = new Set<string>();
	for (const item of findings ?? []) {
		check(nonempty(item.finding_id) && nonempty(item.check) && nonempty(item.detail), "invalid finding");
		check(!ids.has(item.finding_id), "duplicate finding");
		ids.add(item.finding_id);
	}
	if (row.status === "pass")
		check(!findings?.length && exemptions === undefined, "pass must have no findings or exemptions");
	else if (row.status === "pass_with_exemptions") {
		check(
			ids.size > 0 && exemptions !== undefined && exemptions.length === ids.size,
			"exemptions must cover findings",
		);
		const seen = new Set<string>();
		for (const item of exemptions) {
			check(
				nonempty(item.finding_id) &&
					nonempty(item.reason) &&
					ids.has(item.finding_id) &&
					!seen.has(item.finding_id),
				"invalid exemption coverage",
			);
			seen.add(item.finding_id);
		}
	} else check(exemptions === undefined, "exemptions only allowed with pass_with_exemptions");
}
function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

export function normalizeContentReviews(value: unknown, phase: string): Row[] {
	check(/^\d{2,3}(?:\.\d{1,3}){0,4}$/.test(phase) && normalizePhaseNumber(phase) === phase, "phase");
	if (value === undefined || value === null) return [];
	check(Array.isArray(value) && value.length <= 50, "reviews must be an array");
	const result = value.map((entry) => {
		closed(entry, [
			"phase",
			"plan",
			"status",
			"reviewer",
			"inputsHash",
			"findings",
			"exemptions",
			"summaryTitle",
			"summaryMd",
			"entry",
			"scope",
			"snapshotId",
		]);
		if (entry.phase !== undefined) check(normalizePhaseNumber(line(entry.phase, 32)) === phase, "cross-phase review");
		const rawPlan = line(entry.plan, 36);
		check(/^\d{1,3}(?:\.\d{1,3}){0,4}-\d{1,2}$/.test(rawPlan), "plan");
		const plan = normalizePlanKey(rawPlan);
		check(plan?.startsWith(`${phase}-`) && !plan.endsWith("-00"), "cross-phase plan");
		const status = line(entry.status, 40),
			reviewer = line(entry.reviewer, 120);
		check(["pass", "pass_with_exemptions", "fail", "inconclusive", "blocked"].includes(status), "status");
		const out: Row = { phase, plan, status, reviewer };
		if (entry.inputsHash !== undefined) out.inputsHash = line(entry.inputsHash, 128);
		for (const key of ["findings", "exemptions"] as const) {
			if (entry[key] === undefined) continue;
			const items = entry[key];
			check(Array.isArray(items) && items.length <= 50, key);
			out[key] = items.map((item) => {
				const fields = key === "findings" ? ["finding_id", "check", "detail"] : ["finding_id", "reason"];
				closed(item, fields);
				return Object.fromEntries(fields.map((f) => [f, line(item[f], 600, f === "detail")]));
			});
		}
		if (entry.summaryTitle !== undefined) out.summaryTitle = line(entry.summaryTitle, 300);
		if (entry.summaryMd !== undefined) {
			check(
				typeof entry.summaryMd === "string" &&
					entry.summaryMd.length <= 8000 &&
					entry.summaryMd.trim() &&
					!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(entry.summaryMd.replace(/\r?\n|\t/g, "")),
				"summaryMd",
			);
			out.summaryMd = entry.summaryMd;
		}
		if (entry.entry !== undefined) out.entry = line(entry.entry, 1000, true);
		if (entry.scope !== undefined) {
			check(Array.isArray(entry.scope) && entry.scope.length <= 100, "scope");
			out.scope = entry.scope.map((path) => {
				const p = line(path, 1024);
				check(
					!p.startsWith("/") && !p.includes("\\") && !p.split("/").some((v) => v === ".." || v === "." || !v),
					"scope path",
				);
				return p;
			});
		}
		if (entry.snapshotId !== undefined) out.snapshotId = line(entry.snapshotId, 120);
		check(
			(out.summaryMd !== undefined &&
				out.summaryTitle !== undefined &&
				(out.scope !== undefined || out.snapshotId !== undefined)) ||
				(out.summaryMd === undefined && out.summaryTitle === undefined && out.scope === undefined),
			"close payload fields",
		);
		validateStatus(out);
		check(JSON.stringify(out).length <= 131072, "payload too large");
		return out;
	});
	return result;
}

export function projectContentReviews(
	status: Row,
	reviews: Row[],
	options: {
		phase: string;
		timestamp: string;
		planText: string;
		phaseDir: string;
		meta: Row;
		overlay?: ReadonlyMap<string, string>;
		previewSnapshot?: Row;
	},
): void {
	const normalized = normalizeContentReviews(reviews, options.phase);
	if (!normalized.length) return;
	check(isPlainObject(status) && isPlainObject(status.plans) && isPlainObject(status.session), "status structure");
	check(
		isAbsolute(options.phaseDir) &&
			basename(dirname(options.phaseDir)) === "phases" &&
			basename(dirname(dirname(options.phaseDir))) === "PhysGo",
		"phase directory",
	);
	check(normalizePhaseNumber(basename(options.phaseDir).split("-")[0]) === options.phase, "phase directory mismatch");
	check(
		/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(options.timestamp) &&
			Number.isFinite(Date.parse(options.timestamp)),
		"timestamp",
	);
	check(typeof options.planText === "string" && isPlainObject(options.meta), "plan metadata");
	if (options.overlay !== undefined) {
		check(options.overlay instanceof Map, "overlay");
		for (const [key, value] of options.overlay)
			check(["state.json", "STATE.md", "CONTEXT.md"].includes(key) && typeof value === "string", "overlay field");
	}
	const planCandidates = [`${options.phase}-PLAN.md`, "PLAN.md"].filter((name) =>
		existsSync(join(options.phaseDir, name)),
	);
	check(
		planCandidates.length === 1 && document(options.phaseDir, planCandidates[0], true) === options.planText,
		"plan differs from disk",
	);
	check(
		canonicalJson(objectFile(options.phaseDir, ".physgo-phase.json")) === canonicalJson(options.meta),
		"phase metadata differs from disk",
	);
	const next = structuredClone(status);
	const plans = next.plans as Row,
		session = next.session as Row;
	for (const [key, value] of Object.entries(plans))
		check(normalizePlanKey(key) === key && isPlainObject(value), "invalid or noncanonical plan status");
	let revision = session.revision ?? 0;
	check(typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0, "revision");
	for (const item of normalized) {
		const key = item.plan as string;
		const existing = plans[key];
		check(existing === undefined || isPlainObject(existing), "plan status");
		const base = resolve(options.phaseDir, "../..");
		const hash = contentReviewInputsHash(base, options.phase, key, { status: next, overlay: options.overlay });
		check(item.inputsHash === undefined || item.inputsHash === hash, "inputsHash is stale");
		let closePayload: Row | undefined;
		if (item.summaryMd !== undefined) {
			check(typeof item.snapshotId === "string", "close review requires a frozen snapshot");
			if (options.previewSnapshot !== undefined) {
				check(
					isPlainObject(options.previewSnapshot) &&
						options.previewSnapshot.snapshot_id === item.snapshotId &&
						options.previewSnapshot.status === "active",
					"preview snapshot does not match",
				);
			}
			const summaryTitle = item.summaryTitle as string;
			const summaryMd = item.summaryMd as string;
			const entry = (item.entry as string | undefined) ?? "";
			const coverage = validateCoverage(base, options.phase, key, item.snapshotId, {
				status: next,
				overlay: options.overlay,
				payload: { summary_title: summaryTitle, summary_md: summaryMd, entry },
				...(options.previewSnapshot ? { previewSnapshot: options.previewSnapshot } : {}),
			});
			check(
				coverage.ok === true && coverage.status === "active" && coverage.snapshot_id === item.snapshotId,
				"snapshot stale or invalid",
			);
			const canonical = coverage.canonical_members,
				included = coverage.included_members;
			check(
				Array.isArray(canonical) &&
					canonical.every((v) => typeof v === "string") &&
					Array.isArray(included) &&
					included.every((v) => typeof v === "string"),
				"snapshot members",
			);
			const scope = [...new Set([...canonical, ...included] as string[])].sort();
			check(scope.length > 0, "snapshot scope");
			if (item.scope !== undefined) {
				const requested = [...new Set(item.scope as string[])].sort();
				check(JSON.stringify(requested) === JSON.stringify(scope), "snapshot scope mismatch");
			}
			check(
				coverage.content_review_inputs_hash === hash &&
					typeof coverage.snapshot_sha256 === "string" &&
					typeof coverage.assessment_projection_hash === "string" &&
					typeof coverage.coverage_policy_version === "string" &&
					isPlainObject(coverage.close_text_sha256),
				"snapshot bindings",
			);
			closePayload = {
				hash: closePayloadHash(
					base,
					options.phase,
					key,
					{ summaryTitle, summaryMd, entry, scope },
					{
						status: next,
						overlay: options.overlay,
						includedMembers: included as string[],
					},
				),
				scope,
				snapshot_id: item.snapshotId,
				snapshot_sha256: coverage.snapshot_sha256,
				assessment_projection_hash: coverage.assessment_projection_hash,
				coverage_policy_version: coverage.coverage_policy_version,
				close_text_sha256: {
					summary_title: coverage.close_text_sha256.summary_title,
					summary_md: coverage.close_text_sha256.summary_md,
					entry: coverage.close_text_sha256.entry,
					combined: coverage.close_text_sha256.combined,
				},
			};
		}
		const cr: Row = {
			status: item.status,
			reviewed_at: options.timestamp,
			reviewer: item.reviewer,
			inputs_hash: hash,
		};
		if (closePayload) cr.close_payload = closePayload;
		if (item.findings !== undefined) cr.findings = structuredClone(item.findings);
		if (item.exemptions !== undefined) cr.exemptions = structuredClone(item.exemptions);
		plans[key] = { ...(existing as Row | undefined), content_review: cr };
		check(revision < Number.MAX_SAFE_INTEGER, "revision overflow");
		session.revision = ++revision;
	}
	status.plans = plans;
	status.session = session;
}
