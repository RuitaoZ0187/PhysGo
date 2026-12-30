import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { existsSync, lstatSync, readFileSync, realpathSync } from "../engine/files.ts";
import { isPlaceholderOnly } from "../engine/plan-text.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { canonicalJson, isPlainObject } from "./contract.ts";
import { assessmentReadiness } from "./repository-assessment.ts";
import { validateCoverage } from "./repository-coverage.ts";
import { previewDirtyClear } from "./repository-dirty.ts";
import { document, phaseDirectories, phaseDocuments, type Row } from "./repository-plan.ts";
import { canonicalReviewScope, closePayloadHash, contentReviewInputsHash } from "./repository-scope.ts";
import { closeTextHashes } from "./repository-snapshot.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

function check(ok: unknown, message: string): asserts ok {
	if (!ok) throw new Error(`Plan close blocked: ${message}`);
}
function validLine(v: unknown, max: number, empty = false): v is string {
	return (
		typeof v === "string" && v.length <= max && (empty || !!v.trim()) && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(v)
	);
}
function verifyEvidence(base: string, values: unknown, allowRoot: (dir: string) => boolean) {
	if (values === undefined) return;
	check(Array.isArray(values) && values.length <= 100, "invalid evidencePaths");
	const root = dirname(base);
	for (const entry of values) {
		check(validLine(entry, 1024), "invalid evidence path");
		if (/^(?:obs|observation):/u.test(entry)) {
			const body = entry.slice(entry.indexOf(":") + 1).trim();
			check(
				(body.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 2 && !/^(?:todo|pending|unknown|none|tbd)$/iu.test(body),
				"unverified observation",
			);
			continue;
		}
		check(!/^(?:url:|[a-z]+:\/\/)/iu.test(entry), "URL is not verified evidence");
		const raw = entry.split("#")[0];
		check(
			!isAbsolute(raw) &&
				!raw.includes("\\") &&
				raw.split("/").every((p) => p && p !== "." && p !== ".." && !p.startsWith(".")),
			"unsafe evidence path",
		);
		const path = resolve(root, raw),
			relative = path.slice(root.length + 1);
		check(
			path.startsWith(root + sep) && relative && allowRoot(dirname(path)),
			"evidence path outside permitted root",
		);
		check(existsSync(path) && realpathSync(path) === path, "missing or linked evidence");
		const stat = lstatSync(path);
		check(
			(stat.isDirectory() || (stat.isFile() && stat.nlink === 1)) && (stat.mode & 0o444) !== 0,
			"unsafe evidence",
		);
		if (stat.isFile()) readFileSync(path);
	}
}
function validReview(cr: Row) {
	check(["pass", "pass_with_exemptions"].includes(String(cr.status)), "content review not passed");
	check(
		cr.reviewer === "phy-content-review" && validLine(cr.inputs_hash, 128) && validLine(cr.reviewed_at, 120),
		"invalid content review",
	);
	const findings = cr.findings;
	check(findings == null || Array.isArray(findings), "invalid findings");
	const ids = new Set<string>();
	for (const finding of (findings ?? []) as unknown[]) {
		check(
			isPlainObject(finding) &&
				validLine(finding.finding_id, 600) &&
				validLine(finding.check, 600) &&
				validLine(finding.detail, 600),
			"invalid finding",
		);
		check(!ids.has(finding.finding_id), "duplicate finding");
		if (finding.evidence != null)
			check(
				Array.isArray(finding.evidence) && finding.evidence.every((v) => typeof v === "string"),
				"invalid finding evidence",
			);
		ids.add(finding.finding_id);
	}
	if (cr.status === "pass") check(ids.size === 0 && cr.exemptions == null, "pass review has findings");
	else {
		check(Array.isArray(cr.exemptions) && cr.exemptions.length === ids.size && ids.size > 0, "invalid exemptions");
		const seen = new Set<string>();
		for (const x of cr.exemptions) {
			check(
				isPlainObject(x) &&
					validLine(x.finding_id, 600) &&
					validLine(x.reason, 600) &&
					ids.has(x.finding_id) &&
					!seen.has(x.finding_id),
				"invalid exemption",
			);
			seen.add(x.finding_id);
		}
	}
}

export function projectPlanClose(
	base: string,
	status: Row,
	item: Row,
	options: {
		timestamp: string;
		stamp: string;
		allowRoot: (dir: string) => boolean;
		overlay?: ReadonlyMap<string, string>;
	},
): { status: Row; sectionHash: string; snapshotId: string; alreadyClosed: boolean } {
	check(isAbsolute(base) && basename(base) === "PhysGo" && options.allowRoot(base), "invalid project root");
	check(
		isPlainObject(item) &&
			Object.keys(item).every((k) =>
				["phase", "plan", "summaryTitle", "summaryMd", "entry", "evidencePaths", "snapshotId"].includes(k),
			),
		"invalid request",
	);
	const phase = normalizePhaseNumber(item.phase),
		plan = normalizePlanKey(item.plan);
	check(phase && plan && plan.startsWith(`${phase}-`) && !plan.endsWith("-00"), "invalid plan");
	check(
		validLine(item.summaryTitle, 300) &&
			typeof item.summaryMd === "string" &&
			item.summaryMd.length <= 8000 &&
			!!item.summaryMd.trim(),
		"invalid summary",
	);
	check(item.entry === undefined || validLine(item.entry, 1000, true), "invalid context entry");
	const entryText = (item.entry as string | undefined) ?? "",
		title = item.summaryTitle,
		summaryMd = item.summaryMd;
	check(
		/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(options.timestamp) &&
			Number.isFinite(Date.parse(options.timestamp)),
		"invalid timestamp",
	);
	check(/^\d{8}T\d{12}$/.test(options.stamp), "invalid close stamp");
	check(isPlainObject(status) && isPlainObject(status.plans) && isPlainObject(status.session), "invalid status");
	const phaseInfo = phaseDirectories(base).find((p) => p.phaseId === phase);
	check(phaseInfo, "phase unavailable");
	const phaseDir = join(base, "phases", phaseInfo.dirName);
	check(options.allowRoot(phaseDir), "phase outside permitted root");
	const docs = phaseDocuments(base, phaseInfo);
	check(
		docs.valid &&
			docs.file &&
			docs.meta &&
			docs.meta.schema_version === 1 &&
			!docs.meta.archived &&
			!docs.meta.archive_ref,
		"plan unavailable or archived",
	);
	const section = docs.plans.get(plan)?.content;
	check(typeof section === "string" && !!section, "undeclared plan");
	const planText = document(phaseDir, docs.file, true);
	const sectionHash = sha256Hex(
		section
			.split("\n")
			.map((v) => v.trimEnd())
			.join("\n")
			.trimEnd(),
	);
	const original = status.plans[plan];
	check(isPlainObject(original), "missing assessment");
	const review = original.content_review;
	const prior = original.acceptance,
		history = status.close_history;
	if (
		isPlainObject(prior) &&
		prior.accepted_by_user === true &&
		prior.stale !== true &&
		Array.isArray(history) &&
		isPlainObject(review) &&
		isPlainObject(review.close_payload)
	) {
		const snapshotId = review.close_payload.snapshot_id;
		if (typeof snapshotId === "string" && history.some((h) => isPlainObject(h) && h.snapshot_id === snapshotId))
			return { status: structuredClone(status), sectionHash, snapshotId, alreadyClosed: true };
	}
	check(
		isPlainObject(original.assessment) && original.assessment.status === "pass" && original.assessment.stale !== true,
		"missing assessment",
	);
	const assessment = original.assessment;
	check(
		!Array.isArray(assessment.evidence_versions) && isPlainObject(assessment.evidence_versions),
		"evidence_legacy_requires_recheck",
	);
	const oldHash = original.plan_hash,
		wholeHash = sha256Hex(planText);
	check(oldHash === undefined || oldHash === null || oldHash === sectionHash || oldHash === wholeHash, "plan changed");
	const normalizedEntry = { ...original, plan_hash: sectionHash };
	const ready = assessmentReadiness(normalizedEntry, plan, {
		phase,
		timestamp: options.timestamp,
		planText,
		phaseDir,
		meta: docs.meta,
	});
	check(
		ready.ready &&
			ready.evidenceVersionState === "current" &&
			Array.isArray(assessment.criteria) &&
			assessment.criteria.length > 0,
		`assessment not ready: ${ready.state}`,
	);
	verifyEvidence(base, item.evidencePaths, options.allowRoot);
	// The reviewed snapshot binds the exact summary, assessment and evidence.
	// Require real text without prescribing a language or section headings.
	check(!isPlaceholderOnly(summaryMd), "summary_incomplete");
	check(isPlainObject(review), "content review required");
	validReview(review);
	const payload = review.close_payload;
	check(isPlainObject(payload), "content review payload required");
	const fields = [
		"hash",
		"scope",
		"snapshot_id",
		"snapshot_sha256",
		"assessment_projection_hash",
		"coverage_policy_version",
		"close_text_sha256",
	];
	check(
		Object.keys(payload).every((k) => fields.includes(k)),
		"invalid content review payload",
	);
	const snapshotId = payload.snapshot_id;
	check(typeof snapshotId === "string" && /^rs-[0-9a-f]{16}$/.test(snapshotId), "missing snapshot");
	if (item.snapshotId !== undefined) check(item.snapshotId === snapshotId, "snapshot mismatch");
	check(
		Array.isArray(payload.scope) && payload.scope.length > 0 && payload.scope.every((v) => validLine(v, 1024)),
		"invalid scope",
	);
	const requestedScope = [...new Set(payload.scope as string[])].sort();
	check(
		requestedScope.length === payload.scope.length &&
			canonicalJson(requestedScope) ===
				canonicalJson(
					[
						...canonicalReviewScope(base, phase, plan, {
							status,
							overlay: options.overlay,
							allowRoot: options.allowRoot,
						}),
					].sort(),
				),
		"content review scope changed",
	);
	const hash = contentReviewInputsHash(base, phase, plan, {
		status,
		overlay: options.overlay,
		allowRoot: options.allowRoot,
	});
	check(review.inputs_hash === hash, "content review inputs stale");
	const frozen = validateCoverage(base, phase, plan, snapshotId, {
		status,
		overlay: options.overlay,
		payload: { summary_title: title, summary_md: summaryMd, entry: entryText },
	});
	check(frozen.ok === true && frozen.status === "active", "snapshot stale or invalid");
	check(
		payload.snapshot_sha256 === frozen.snapshot_sha256 &&
			payload.assessment_projection_hash === frozen.assessment_projection_hash &&
			payload.coverage_policy_version === frozen.coverage_policy_version &&
			canonicalJson(payload.close_text_sha256) ===
				canonicalJson(closeTextHashes({ summary_title: title, summary_md: summaryMd, entry: entryText })),
		"snapshot binding mismatch",
	);
	const included = frozen.included_members;
	check(Array.isArray(included) && included.every((v) => typeof v === "string"), "invalid snapshot members");
	const closeHash = closePayloadHash(
		base,
		phase,
		plan,
		{ summaryTitle: title, summaryMd, entry: entryText, scope: requestedScope },
		{ status, overlay: options.overlay, allowRoot: options.allowRoot, includedMembers: included as string[] },
	);
	check(payload.hash === closeHash, "content review payload stale");
	const currentRevision = status.session.revision ?? 0;
	check(
		typeof currentRevision === "number" && Number.isSafeInteger(currentRevision) && currentRevision >= 0,
		"invalid revision",
	);
	previewDirtyClear(JSON.stringify(status), phase, currentRevision);
	const next = structuredClone(status);
	const nextPlans = next.plans as Row,
		nextEntry = nextPlans[plan] as Row,
		session = next.session as Row;
	const revision = session.revision ?? 0;
	check(
		typeof revision === "number" &&
			Number.isSafeInteger(revision) &&
			revision >= 0 &&
			revision <= Number.MAX_SAFE_INTEGER - 2,
		"invalid revision",
	);
	check(next.close_history === undefined || Array.isArray(next.close_history), "invalid close history");
	const closeId = `close-${options.stamp}`,
		closeHistory = (next.close_history ?? []) as unknown[];
	check(!closeHistory.some((h) => isPlainObject(h) && h.close_id === closeId), "duplicate close ID");
	nextEntry.plan_hash = sectionHash;
	nextEntry.acceptance = { accepted_by_user: true, accepted_at: options.timestamp };
	if (next.plan_shared_hash != null && next.plan_shared_hash !== docs.sharedHash)
		throw new Error("Shared PLAN changed. Run phase_sync_plan before acceptance.");
	next.plan_shared_hash = docs.sharedHash;
	next.plan_decl_hash = sha256Hex(
		[docs.meta.primary_type, docs.declarationSubtypes.join(","), [...docs.plans.keys()].join(" ")].join("|"),
	);
	closeHistory.push({
		close_id: closeId,
		close_stamp: options.stamp,
		committed_at: options.timestamp,
		snapshot_id: snapshotId,
		summary_title_sha256: sha256Hex(title),
		summary_md_sha256: sha256Hex(summaryMd),
		entry: entryText,
		plan_hash: sectionHash,
	});
	next.close_history = closeHistory;
	session.revision = revision + 2;
	return { status: next, sectionHash, snapshotId, alreadyClosed: false };
}
