import { basename, isAbsolute, join, resolve } from "node:path";
import { existsSync, lstatSync, readdirSync } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { isPlainObject } from "./contract.ts";
import { assessmentReadiness } from "./repository-assessment.ts";
import { previewDirtyClear } from "./repository-dirty.ts";
import { document, objectFile, phaseDirectories, phaseDocuments, type Row, record } from "./repository-plan.ts";
import { assertUnambiguousEvidence } from "./repository-scope.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
const KEY_HEADING = /^#{2,3}\s+(\d{1,3}(?:\.\d+)*\s*-\s*\d{1,2})(?:\s|$)/u;
const PROMOTION = /^<!-- phy-promotion: ([0-9]+(?:\.[0-9]+)*-[0-9]{2}):[0-9a-f]{12} -->$/u;
const HASH = /^\s*>\s*phy-plan-section-hash:\s*([0-9a-f]{64})\s*$/u;

interface Finding {
	check: string;
	level: "blocker" | "report";
	detail: string;
	plan: string | null;
	evidence: string[];
}

function finding(
	check: string,
	detail: string,
	plan: string | null = null,
	evidence: string[] = [],
	level: Finding["level"] = "blocker",
): Finding {
	return { check, level, detail, plan, evidence };
}

function accepted(value: unknown) {
	return isPlainObject(value) && value.accepted_by_user === true && value.stale !== true;
}

function fail(code: string, description: string): never {
	throw Object.assign(new Error(description), { code });
}

function locate(base: string, phase: string) {
	if (
		!isAbsolute(base) ||
		resolve(base) !== base ||
		basename(base) !== "PhysGo" ||
		normalizePhaseNumber(phase) !== phase
	)
		throw new Error("Invalid phase alignment scope");
	return phaseDirectories(base).find((p) => p.phaseId === phase);
}

function archived(base: string, phase: string, phasePath: string, status: Row) {
	const meta = objectFile(base, `${phasePath}/.physgo-phase.json`);
	const persistedStatus = objectFile(base, `${phasePath}/.physgo-status.json`);
	const state = objectFile(base, "state.json");
	const hasMarker = (row?: Row) => !!(row?.archived || row?.archive_ref || row?.archive);
	return !!(
		hasMarker(meta) ||
		hasMarker(persistedStatus) ||
		hasMarker(status) ||
		Object.hasOwn(record(state?.archived_phases), phase)
	);
}

function documentLines(base: string, path: string, overlay?: ReadonlyMap<string, string>) {
	const file = join(base, path);
	const exists = existsSync(file);
	if (exists) {
		const st = lstatSync(file);
		if (!st.isFile() || st.size > MAX_DOCUMENT_BYTES) throw new Error("Invalid alignment document");
	}
	const text = overlay?.get(path) ?? (exists ? document(base, path, true) : undefined);
	if (text === undefined) return;
	if (
		typeof text !== "string" ||
		Buffer.byteLength(text) > MAX_DOCUMENT_BYTES ||
		Buffer.from(text).toString("utf8") !== text
	)
		throw new Error("Invalid alignment document");
	// Fences and multiline HTML comments cannot supply headings, hash bindings or promotion markers.
	let fence = "";
	let comment = false;
	return text
		.replace(/^\uFEFF/u, "")
		.split(/\r\n|\r|\n/u)
		.map((line) => {
			const trimmed = line.trim();
			if (comment) {
				if (trimmed.includes("-->")) comment = false;
				return "";
			}
			const marker = /^(\x60{3,}|~{3,})(.*)$/u.exec(trimmed);
			if (fence) {
				if (marker?.[1].startsWith(fence) && !marker[2]) fence = "";
				return "";
			}
			if (marker) {
				fence = marker[1];
				return "";
			}
			if (/^(?: {4}|\t)/u.test(line)) return "";
			if (PROMOTION.test(trimmed)) return line;
			const ordinary: string[] = [];
			let offset = 0;
			for (let start = line.indexOf("<!--"); start >= 0; start = line.indexOf("<!--", offset)) {
				ordinary.push(line.slice(offset, start));
				const end = line.indexOf("-->", start + 4);
				if (end < 0) {
					comment = true;
					return ordinary.join("");
				}
				offset = end + 3;
			}
			return offset ? ordinary.join("") + line.slice(offset) : line;
		});
}

function keyFromHeading(line: string) {
	return normalizePlanKey(KEY_HEADING.exec(line.trim())?.[1]);
}

function keyFromPromotion(line: string) {
	return normalizePlanKey(PROMOTION.exec(line.trim())?.[1]);
}

function phaseBlock(lines: string[], phase: string) {
	const heading = (line: string) => /^##\s+\S/u.test(line.trim());
	const start = lines.findIndex(
		(line) => normalizePhaseNumber(/^##\s+Phase\s+(\d+(?:\.\d+)*)/u.exec(line.trim())?.[1]) === phase,
	);
	if (start < 0) return undefined;
	const end = lines.findIndex((line, i) => i > start && heading(line));
	return lines.slice(start + 1, end < 0 ? undefined : end);
}

function phaseSets(valid: boolean, declared: string[], statusKeys: string[], summary: string[], promoted: string[]) {
	const unique = (items: string[]) => [...new Set(items)].sort();
	const reference = new Set(declared);
	const other = new Set([...statusKeys, ...summary, ...promoted]);
	return {
		ok:
			valid &&
			[statusKeys, summary, promoted].every((items) => {
				const keys = new Set(items);
				return keys.size === reference.size && declared.every((key) => keys.has(key));
			}),
		declared,
		status_keys: unique(statusKeys),
		summary_sections: unique(summary),
		promoted_keys: unique(promoted),
		missing_in_declared: unique([...other].filter((key) => !reference.has(key))),
		extra_outside_declared: unique(declared.filter((key) => !other.has(key))),
	};
}

function addGhosts(
	findings: Finding[],
	declared: Set<string>,
	project: { path: string; lines: string[] },
	phaseSources: { path: string; lines: string[] }[],
	plans: Row,
	orphaned: Row,
	statusPath: string,
) {
	const ghosts = new Map<string, Finding>();
	const add = (key: string, path: string, exempt: boolean) => {
		if (declared.has(key)) return;
		const old = ghosts.get(key);
		if (!old) {
			ghosts.set(
				key,
				finding(
					"undeclared_plan_sections",
					`${key} appears outside the PLAN declaration`,
					key,
					[path],
					exempt ? "report" : "blocker",
				),
			);
			return;
		}
		if (!old.evidence.includes(path)) old.evidence.push(path);
		if (!exempt) old.level = "blocker";
	};
	for (const source of [project, ...phaseSources]) {
		for (const [i, line] of source.lines.entries()) {
			const key = keyFromHeading(line);
			if (!key) continue;
			let exempt = false;
			if (source === project && !declared.has(key)) {
				let end = i + 1;
				while (end < source.lines.length && !/^#{1,6}\s+\S/u.test(source.lines[end].trim())) end++;
				exempt =
					Object.hasOwn(orphaned, key) ||
					/migrated|withdrawn|correction|已迁移|撤回|纠正/iu.test(source.lines.slice(i, end).join("\n"));
			}
			add(key, source.path, exempt);
		}
	}
	for (const key of Object.keys(plans)) add(normalizePlanKey(key) ?? key, statusPath, false);
	findings.push(...ghosts.values());
}

function inspect(base: string, phase: string, status: Row, overlay?: ReadonlyMap<string, string>) {
	const focus = locate(base, phase);
	const none = {
		status: "none",
		findings: [] as Finding[],
		plans: {} as Record<string, Finding[]>,
		sets: phaseSets(false, [], [], [], []),
	};
	if (!focus) return none;
	const path = `phases/${focus.dirName}`;
	if (archived(base, phase, path, status)) return { ...none, archived: true };
	if (overlay) {
		for (const supplied of overlay.keys()) {
			if (
				!/^[^/\\\p{Cc}\p{Cf}]+(?:\/[^/\\\p{Cc}\p{Cf}]+)*$/u.test(supplied) ||
				supplied.split("/").some((part) => part === "." || part === "..")
			)
				throw new Error("Invalid phase alignment overlay path");
		}
	}
	const plans = record(status.plans);
	const revision = record(status.session).revision ?? 0;
	try {
		if (typeof revision !== "number") throw new Error("Invalid phase revision");
		previewDirtyClear(JSON.stringify(status), phase, revision);
	} catch {
		return { ...none, status: "divergent", findings: [finding("status_file", "Invalid phase status")] };
	}
	const summaryPath = `${path}/${phase}-SUMMARY.md`;
	const contextPath = `${path}/${phase}-CONTEXT.md`;
	const statusPath = `PhysGo/${path}/.physgo-status.json`;
	const projectLines = documentLines(base, "CONTEXT.md", overlay) ?? [];
	const projectSection = phaseBlock(projectLines, phase);
	const summary = documentLines(base, summaryPath, overlay) ?? [];
	const context = documentLines(base, contextPath, overlay);
	let docs: ReturnType<typeof phaseDocuments> | undefined;
	try {
		docs = phaseDocuments(base, focus);
	} catch (error) {
		if (
			!(error instanceof Error) ||
			!/^(?:Ambiguous phase plan file|Invalid plan heading or number|Too many plan sections|Invalid, duplicate or mismatched plan section|Ambiguous plan file)$/u.test(
				error.message,
			)
		)
			throw error;
	}
	const declaredPlans = docs?.valid ? [...docs.plans].filter(([, value]) => value.content !== undefined) : [];
	const declared = declaredPlans.map(([key]) => key);
	const empty =
		!Object.keys(plans).length &&
		!accepted(status.phase_acceptance) &&
		!projectSection &&
		!context &&
		!readdirSync(join(base, path)).some(
			(name) => name.endsWith("-PLAN.md") || /^\d{1,3}(?:\.\d+)*-\d{1,2}-SUMMARY\.md$/u.test(name),
		);
	if (empty && !docs?.file) return none;
	const findings: Finding[] = [];
	const perPlan: Record<string, Finding[]> = {};
	const summaryKeys = summary.flatMap((line) => {
		const key = /^##\s/u.test(line.trim()) && keyFromHeading(line);
		return key ? [key] : [];
	});
	const contextKeys = (context ?? []).flatMap((line) => {
		const key = keyFromPromotion(line);
		return key ? [key] : [];
	});
	const sets = declared.length ? phaseSets(true, declared, Object.keys(plans), summaryKeys, contextKeys) : none.sets;
	const sections = new Map(declaredPlans);
	const planText = docs?.valid && docs.file ? document(join(base, path), docs.file, true) : "";

	for (const [plan, value] of Object.entries(plans)) {
		const entry = record(value);
		const checks: Finding[] = [];
		perPlan[plan] = checks;
		if (!accepted(entry.acceptance)) continue;
		const section = sections.get(plan)?.content;
		if (!section || !docs) {
			checks.push(finding("plan_declaration", "Accepted plan has no valid declaration", plan));
		} else {
			const hash = sha256Hex(
				section
					.split("\n")
					.map((line) => line.trimEnd())
					.join("\n")
					.trimEnd(),
			);
			if (entry.plan_hash !== hash)
				checks.push(
					finding("plan_hash_binding", "Stored plan hash differs from the current section", plan, [statusPath]),
				);

			const assessment = record(entry.assessment);
			let readiness: ReturnType<typeof assessmentReadiness> | undefined;
			try {
				assertUnambiguousEvidence(base, phase, [assessment]);
				// Alignment checks evidence and criterion coverage of an already accepted plan.
				// It does not run the separate assessment finality gate a second time.
				readiness = assessmentReadiness(
					{
						...entry,
						plan_hash: hash,
						assessment: {
							...assessment,
							status: "pass",
							provisional: undefined,
							reviewed_by: undefined,
							stale: false,
						},
					},
					plan,
					{ phase, timestamp: "", planText, phaseDir: docs.dir, meta: record(docs.meta) },
				);
			} catch {
				checks.push(finding("evidence_binding", "Evidence is unavailable or ambiguous", plan, [statusPath]));
			}
			if (readiness?.evidenceVersionState === "stale")
				checks.push(finding("evidence_binding", "Accepted evidence changed or is missing", plan, [statusPath]));
			if (readiness?.evidenceVersionState === "legacy")
				checks.push(
					finding(
						"evidence_binding",
						"Legacy evidence has no saved digest and needs rechecking",
						plan,
						[statusPath],
						"report",
					),
				);
			if (
				!Array.isArray(assessment.criteria) ||
				!assessment.criteria.length ||
				(readiness && !readiness.ready && readiness.evidenceVersionState !== "stale")
			)
				checks.push(
					finding("criterion_coverage", "Missing, non-passing or unverifiable plan criteria", plan, [statusPath]),
				);
			const versions = record(assessment.evidence_versions);
			const recordedVersions = [
				Array.isArray(assessment.evidence_versions) ? assessment.evidence_versions : versions.evidence,
				...Object.values(record(versions.criteria)),
			].flat();
			if (recordedVersions.some((version) => ["url", "missing"].includes(String(record(version).kind))))
				checks.push(
					finding(
						"external_evidence_unverified",
						"Some evidence has no verified local version",
						plan,
						[statusPath],
						"report",
					),
				);

			const starts = summary.flatMap((line, i) =>
				/^##\s/u.test(line.trim()) && keyFromHeading(line) === plan ? [i] : [],
			);
			if (starts.length !== 1) {
				checks.push(
					finding("summary_section", "Expected exactly one plan SUMMARY section", plan, [`PhysGo/${summaryPath}`]),
				);
			} else {
				const start = starts[0];
				const end = summary.findIndex((line, i) => i > start && /^##\s+\S/u.test(line.trim()));
				const body = summary.slice(start + 1, end < 0 ? undefined : end);
				const text = body.join("\n");
				if (!["结果", "证据", "验证"].every((key) => text.includes(key)) || !/限制|未决/u.test(text))
					checks.push(
						finding("summary_section", "Plan SUMMARY lacks required content classes", plan, [
							`PhysGo/${summaryPath}`,
						]),
					);
				const hashes = body.flatMap((line) => HASH.exec(line)?.[1] ?? []);
				if (hashes.length !== 1 || hashes[0] !== hash)
					checks.push(
						finding("summary_hash", "SUMMARY hash differs from the plan section", plan, [
							`PhysGo/${summaryPath}`,
						]),
					);
			}
			if (!(context ?? []).some((line) => PROMOTION.exec(line.trim())?.[1] === plan))
				checks.push(
					finding("promotion", "Phase CONTEXT lacks the plan promotion marker", plan, [`PhysGo/${contextPath}`]),
				);
			const reference = new RegExp(`(?<![\\w.])${plan.replaceAll(".", "\\.")}(?![\\w.])`, "u");
			if (!projectLines.some((line) => keyFromPromotion(line) === plan || reference.test(line)))
				checks.push(finding("promotion", "Project CONTEXT lacks the plan pointer", plan, ["PhysGo/CONTEXT.md"]));
		}
		findings.push(...checks);
	}
	if (!declared.length) {
		findings.push(
			finding("plan_parseable", "Recorded phase work requires a parseable PLAN declaration", null, [
				`PhysGo/${path}/${docs?.file ?? `${phase}-PLAN.md`}`,
			]),
		);
		return { status: "divergent", findings, plans: perPlan, sets };
	}
	addGhosts(
		findings,
		new Set(declared),
		{ path: `PhysGo/CONTEXT.md#Phase ${phase}`, lines: projectSection ?? [] },
		[
			{ path: `PhysGo/${contextPath}`, lines: context ?? [] },
			{ path: `PhysGo/${summaryPath}`, lines: summary },
		],
		plans,
		record(status.orphaned_plans),
		statusPath,
	);
	const divergent = findings.some((item) => item.level === "blocker");
	if (accepted(status.phase_acceptance) && divergent)
		findings.push(finding("phase_acceptance", "Accepted phase has unresolved content"));
	return { status: divergent ? "divergent" : "aligned", findings, plans: perPlan, sets };
}

export function checkAlignment(base: string, phase: string, status: Row, overlay?: ReadonlyMap<string, string>): Row {
	return inspect(base, phase, status, overlay);
}

export function projectPhaseAcceptance(
	base: string,
	phase: string,
	status: Row,
	value: boolean,
	timestamp: string,
	overlay?: ReadonlyMap<string, string>,
): Row {
	const focus = locate(base, phase);
	if (!focus) fail("phase_not_found", "Phase not found");
	if (archived(base, phase, `phases/${focus.dirName}`, status)) fail("phase_archived", "Archived phase is read-only");
	if (typeof value !== "boolean") throw new Error("Expected a boolean phase acceptance");
	if (
		value &&
		(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u.test(timestamp) ||
			!Number.isFinite(Date.parse(timestamp)))
	)
		throw new Error("Invalid phase acceptance timestamp");
	const revision = record(status.session).revision ?? 0;
	if (typeof revision !== "number") throw new Error("Invalid phase revision");
	previewDirtyClear(JSON.stringify(status), phase, revision);
	const plans = record(status.plans);
	if (value) {
		const alignment = inspect(base, phase, status, overlay);
		const declared = alignment.sets.declared;
		if (!declared.length || declared.some((key) => !accepted(record(plans[key]).acceptance)))
			fail("plans_unaccepted", "Every declared plan must be accepted and current");
		if (declared.some((key) => alignment.plans[key]?.some((item) => item.level === "blocker")))
			fail("content_not_closed", "Plan content closure is incomplete");
		if (!alignment.sets.ok) fail("phase_sets_mismatch", "The PLAN, status, SUMMARY and promotion key sets differ");
		if (alignment.status !== "aligned") fail("content_not_closed", "Phase content closure is incomplete");
	}
	const next = structuredClone(status);
	next.phase_acceptance = { accepted_by_user: value, accepted_at: value ? timestamp : null };
	next.session = { ...record(next.session), revision: revision + 1 };
	// As in the 1.1.0 status commit, legacy spellings are migrated without dropping entry data.
	next.plans = Object.fromEntries(
		Object.entries(record(next.plans)).map(([key, entry]) => [normalizePlanKey(key) ?? key, entry]),
	);
	return next;
}
