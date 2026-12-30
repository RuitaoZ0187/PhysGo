import { basename, isAbsolute, join } from "node:path";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { isPlainObject } from "./contract.ts";
import { previewDirtyClear } from "./repository-dirty.ts";
import { planPreambleHash } from "./repository-plan.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

type Row = Record<string, unknown>;
interface AssessmentOptions {
	phase: string;
	timestamp: string;
	planText: string;
	phaseDir: string;
	meta: Row;
}

const codes = ["pass", "fail", "inconclusive"];
const reviewers = ["phy-code-review", "phy-derivation-review"];
const fields = new Set([
	"大目标",
	"小目标（验证点）",
	"小目标验证点",
	"小目标",
	"工作路径",
	"方法指引",
	"方法",
	"完成标准",
]);
const placeholders = new Set([
	"-",
	"n/a",
	"na",
	"none",
	"无",
	"待定",
	"tbd",
	"todo",
	"unknown",
	"pending",
	"待补",
	"待确认",
	"未知",
]);

function check(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new Error(reason);
}
function closed(value: unknown, keys: string[], reason: string): asserts value is Row {
	check(isPlainObject(value) && Object.keys(value).every((key) => keys.includes(key)), reason);
}
function line(value: unknown, limit: number): string {
	check(
		typeof value === "string" &&
			value.trim() &&
			value.trim().length <= limit &&
			!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value),
		"Invalid single-line assessment field",
	);
	return value.trim();
}
function phaseId(value: unknown): string {
	const raw = line(value, 32);
	const phase = normalizePhaseNumber(raw);
	check(/^\d{1,3}(?:\.\d{1,3}){0,4}$/u.test(raw) && phase, "Invalid assessment phase");
	return phase;
}
function planId(value: unknown, phase: string): string {
	const raw = line(value, 36);
	const plan = normalizePlanKey(raw);
	check(
		/^\d{1,3}(?:\.\d{1,3}){0,4}\s*-\s*\d{1,2}$/u.test(raw) &&
			plan !== undefined &&
			plan.startsWith(`${phase}-`) &&
			!plan.endsWith("-00"),
		"Assessment plan must belong to phase",
	);
	return plan;
}
function result(value: unknown) {
	const status = line(value, 40);
	check(codes.includes(status), "Invalid assessment status");
	return status;
}
function reviewer(value: unknown) {
	const reviewedBy = line(value, 120);
	check(reviewers.includes(reviewedBy), "Invalid assessment reviewer");
	return reviewedBy;
}
function evidence(value: unknown, limit: number): string[] {
	check(Array.isArray(value) && value.length > 0 && value.length <= limit, "Assessment requires nonempty evidence");
	return value.map((item) => line(item, 300));
}

export function normalizeAssessments(value: unknown, phase: string): Row[] {
	check(Array.isArray(value) && value.length <= 20, "Expected an assessments array of up to 20 entries");
	if (!value.length) return [];
	const focus = phaseId(phase);
	return value.map((item) => {
		closed(
			item,
			["phase", "plan", "status", "source", "evidence", "criteria", "provisional", "reviewed_by"],
			"Unexpected assessment field",
		);
		const ph = phaseId(item.phase ?? focus);
		check(ph === focus, "Assessment must refer to the focus phase");
		const source = line(item.source, 120);
		check(source === "mechanical" || source === "ai-assisted", "Invalid assessment source");
		const out: Row = {
			phase: ph,
			plan: planId(item.plan, ph),
			status: result(item.status),
			source,
			evidence: evidence(item.evidence, 50),
		};
		if (item.provisional !== undefined) {
			check(typeof item.provisional === "boolean", "Assessment provisional must be boolean");
			out.provisional = item.provisional;
		}
		if (item.reviewed_by !== undefined) out.reviewed_by = reviewer(item.reviewed_by);
		check(
			(out.provisional === false) === (out.reviewed_by !== undefined),
			"Final assessment requires explicit provisional=false and reviewer",
		);
		if (item.criteria !== undefined) {
			check(
				Array.isArray(item.criteria) && item.criteria.length && item.criteria.length <= 50,
				"Invalid assessment criteria",
			);
			const seen = new Set<string>();
			out.criteria = item.criteria.map((criterion) => {
				closed(
					criterion,
					["criterion_id", "status", "evidence", "reviewed_by"],
					"Unexpected assessment criterion field",
				);
				const id = line(criterion.criterion_id, 120);
				check(/^C(?:0|[1-9]\d*)$/u.test(id) && !seen.has(id), "Invalid or duplicate assessment criterion");
				seen.add(id);
				return {
					criterion_id: id,
					status: result(criterion.status),
					evidence: evidence(criterion.evidence, 20),
					...(criterion.reviewed_by !== undefined ? { reviewed_by: reviewer(criterion.reviewed_by) } : {}),
				};
			});
		}
		return out;
	});
}

const heading = /^#{2,3}\s+(\d+(?:\.\d+)*\s*-\s*\d+)(?:\s|$)/u;
const declaration = /^\s*>\s*primary_type\s*:\s*([A-Za-z_]+)\s*(?:\(\+\s*subtypes\s*:\s*([^)]*)\))?\s*$/u;

function field(text: string) {
	const match = /^\s*(?:[-*]\s+)?(?:\*\*)?([^*：:\n]+?)(?:\*\*)?\s*[：:]\s*(.*)$/u.exec(text);
	if (!match || !fields.has(match[1].trim())) return;
	const label = match[1].trim();
	return {
		label: label.startsWith("小目标") ? "小目标" : label.startsWith("方法") ? "方法" : label,
		value: match[2].trim(),
	};
}

function parsePlans(options: AssessmentOptions) {
	const phase = phaseId(options.phase);
	check(options.planText.length <= 4 * 1024 * 1024, "Invalid assessment PLAN");
	const lines = options.planText.replaceAll("\r\n", "\n").split("\n");
	const declarations = lines.slice(0, 30).filter((text) => declaration.test(text));
	const declared = declarations.length === 1 ? declaration.exec(declarations[0]) : null;
	check(declared && declared[1] === options.meta.primary_type, "PLAN declaration does not match phase metadata");
	const subtypes = (declared[2] ?? "")
		.split(",")
		.map((type) => type.trim())
		.filter(Boolean);
	const metaTypes = options.meta.subtypes ?? [];
	check(
		Array.isArray(metaTypes) && JSON.stringify([...metaTypes].sort()) === JSON.stringify([...subtypes].sort()),
		"PLAN subtypes do not match phase metadata",
	);
	const starts: { id: string; row: number }[] = [];
	let fence = "";
	let comment = false;
	for (const [row, current] of lines.entries()) {
		const trimmed = current.trim();
		const marker = /^(\x60{3,}|~{3,})/u.exec(trimmed)?.[1];
		if (marker) {
			if (!fence && !comment) fence = marker;
			else if (fence && marker.startsWith(fence) && marker === trimmed) fence = "";
			continue;
		}
		if (!fence && current.includes("<!--")) comment = true;
		if (fence || comment) {
			check(
				!heading.test(trimmed) && !field(current) && !declaration.test(current),
				"PLAN contains ambiguous declarations",
			);
		} else {
			const id = heading.exec(trimmed)?.[1];
			if (id) starts.push({ id: planId(id.replace(/\s+/gu, ""), phase), row });
		}
		if (current.includes("-->")) comment = false;
	}
	check(starts.length > 0 && starts.length <= 500 && !fence && !comment, "Missing or invalid declared PLAN sections");
	const plans = new Map<string, { hash: string; criteria: string[] }>();
	for (const [index, { id, row }] of starts.entries()) {
		check(!plans.has(id), "Duplicate declared PLAN");
		const section = lines.slice(row, starts[index + 1]?.row);
		const collected = new Map<string, string[]>();
		for (let i = 1; i < section.length; i++) {
			const item = field(section[i]);
			if (!item) continue;
			check(!collected.has(item.label), "Duplicate PLAN field");
			const list = item.value ? [item.value] : [];
			while (i + 1 < section.length && /^\s*[-*]\s+\S/u.test(section[i + 1]) && !field(section[i + 1])) {
				list.push(section[++i].trim().replace(/^[-*]\s+/u, ""));
			}
			check(list.length > 0, "Empty PLAN field");
			collected.set(item.label, list);
		}
		check(collected.size === 5, "Incomplete declared PLAN section");
		let auto = 0;
		const criteria = (collected.get("完成标准") ?? []).map((value) => {
			const explicit = /^(?:C)?(\d{1,12})\s*[.、:)：]\s*.+$/u.exec(value);
			return `C${explicit ? Number(explicit[1]) : ++auto}`;
		});
		check(criteria.length && new Set(criteria).size === criteria.length, "Duplicate completion criterion");
		plans.set(id, {
			hash: sha256Hex(
				section
					.map((text) => text.trimEnd())
					.join("\n")
					.trimEnd(),
			),
			criteria,
		});
	}
	return {
		plans,
		sharedHash: planPreambleHash(lines, starts[0].row),
		declHash: sha256Hex([declared[1], subtypes.join(","), [...plans.keys()].join(" ")].join("|")),
	};
}

export function assessmentCriteria(plan: string, options: AssessmentOptions): readonly string[] {
	const declared = parsePlans(options).plans.get(planId(plan, phaseId(options.phase)));
	check(declared, "Undeclared assessment plan");
	return declared.criteria;
}

function safePart(name: string) {
	return (
		/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,126}$/u.test(name) &&
		!/^(?:auth|credentials?|secrets?|private|tokens?|passwords?|models(?:-store)?|id_(?:rsa|dsa|ecdsa|ed25519))(?:\.|$)/iu.test(
			name,
		)
	);
}
function statusDirectory(path: string) {
	if (!existsSync(path)) return false;
	const info = lstatSync(path);
	check(info.isDirectory() && realpathSync(path) === path, "Unexpected assessment directory");
	return true;
}
function specialist(options: AssessmentOptions, plan: string) {
	const root = options.phaseDir;
	const code = join(root, "work", "code");
	const derivation = join(root, "work", "derivation");
	const codeExists =
		statusDirectory(code) &&
		readdirSync(code)
			.filter((name) => name === plan || name.startsWith(`${plan}-`))
			.some((name) => {
				const directory = join(code, name);
				check(safePart(name), "Invalid code assessment directory");
				return (
					statusDirectory(directory) &&
					existsSync(join(directory, "CODE-PLAN.md")) &&
					lstatSync(join(directory, "CODE-PLAN.md")).isFile()
				);
			});
	const derivationExists =
		statusDirectory(derivation) &&
		["PHYSICS-BRIEF", "DERIVATION-LOG", "BLIND", "AUDIT"].some((name) => {
			const path = join(derivation, `${plan}-${name}.md`);
			return existsSync(path) && lstatSync(path).isFile();
		});
	return { codeExists, derivationExists };
}

function evidenceVersioner(options: AssessmentOptions) {
	const cache = new Map<string, Row>();
	let bytes = 0;
	let files = 0;
	const phaseDir = options.phaseDir;
	const prefix = `PhysGo/phases/${basename(phaseDir)}/`;
	function digest(file: string) {
		const info = lstatSync(file);
		check(info.isFile() && info.nlink === 1 && info.size <= 8 * 1024 * 1024, "Unsafe assessment evidence file");
		bytes += info.size;
		check(++files <= 1000 && bytes <= 64 * 1024 * 1024, "Assessment evidence exceeds read budget");
		const content = readFileSync(file);
		const after = lstatSync(file);
		check(
			info.ino === after.ino &&
				info.dev === after.dev &&
				info.size === content.length &&
				after.size === info.size &&
				info.mtimeMs === after.mtimeMs &&
				info.ctimeMs === after.ctimeMs,
			"Assessment evidence changed during read",
		);
		return { sha256: sha256Hex(content), size: info.size };
	}
	function directoryVersion(directory: string) {
		const manifest = ["phy-evidence-dir-v1\n"];
		let count = 0;
		let entries = 0;
		function visit(dir: string, prefix: string, depth: number) {
			check(depth <= 16, "Assessment evidence directory is too deep");
			for (const name of readdirSync(dir).sort()) {
				check(++entries <= 1000 && safePart(name), "Unsafe assessment evidence directory entry");
				const path = join(dir, name);
				const info = lstatSync(path);
				const relative = prefix + name;
				if (info.isDirectory()) visit(path, `${relative}/`, depth + 1);
				else {
					const hashed = digest(path);
					count++;
					manifest.push(`${relative}\0${hashed.size}\0${hashed.sha256}\n`);
				}
			}
		}
		visit(directory, "", 0);
		return { manifest_sha256: sha256Hex(manifest.join("")), files: count };
	}
	function version(entry: string): Row {
		if (/^(?:url:|[A-Za-z][A-Za-z0-9+.-]*:\/\/)/u.test(entry)) {
			const ref = entry.startsWith("url:") ? entry.slice(4) : entry;
			const authority = /^https?:\/\/([^/?#]+)(?:[/?#]|$)/iu.exec(ref)?.[1];
			check(
				authority && !authority.includes("@") && !/[\s\\]/u.test(ref),
				"Invalid or credential-bearing assessment URL",
			);
			const url = new URL(ref);
			check(
				url.hostname.startsWith("[") ||
					url.hostname
						.replace(/\.$/u, "")
						.split(".")
						.every((part) => /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u.test(part)),
				"Invalid assessment URL",
			);
			return {
				entry,
				kind: "url",
				ref,
				version: sha256Hex(ref),
				resolvable: true,
				fetched: false,
				verified: false,
				verification_level: "resolvable",
			};
		}
		if (/^(?:obs|observation):/u.test(entry)) {
			const norm = entry
				.slice(entry.indexOf(":") + 1)
				.trim()
				.toLowerCase()
				.replace(/[\uFF01-\uFF5E]/gu, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
				.toLowerCase()
				.replaceAll("ß", "ss")
				.replaceAll("ς", "σ");
			if (placeholders.has(norm) || (norm.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 2)
				return { entry, kind: "missing", path: null, verified: false, verification_level: "missing" };
			return {
				entry,
				kind: "observation",
				digest: sha256Hex(norm),
				resolvable: true,
				verified: true,
				verification_level: "recorded",
			};
		}
		const [original, ...parts] = entry.split("#");
		const relative = (original.startsWith(prefix) ? original.slice(prefix.length) : original).replace(/\/$/u, "");
		check(
			!isAbsolute(relative) && !relative.startsWith("PhysGo/") && relative.split("/").every(safePart),
			"Assessment evidence must stay inside the selected phase",
		);
		const path = join(phaseDir, relative);
		const base = { entry, ...(parts.length ? { anchor: parts.join("#") } : {}) };
		if (!existsSync(path))
			return { ...base, kind: "missing", path: prefix + relative, verified: false, verification_level: "missing" };
		const info = lstatSync(path);
		check(realpathSync(path) === path, "Assessment evidence may not follow links");
		if (info.isDirectory())
			return {
				...base,
				kind: "dir",
				path: prefix + relative,
				...directoryVersion(path),
				verified: true,
				verification_level: "manifest",
			};
		check(!original.endsWith("/"), "Evidence directory does not exist");
		return {
			...base,
			kind: "file",
			path: prefix + relative,
			...digest(path),
			verified: true,
			verification_level: "digest",
		};
	}
	return (entry: string) => {
		const recorded = cache.get(entry) ?? version(entry);
		cache.set(entry, recorded);
		return recorded;
	};
}

type Criterion = { criterion_id: string; status: string; evidence: string[]; reviewed_by?: string };

function evidenceVersions(assessment: Row, timestamp: string, get: (entry: string) => Row) {
	return {
		schema_version: 1,
		recorded_at: timestamp,
		evidence: evidence(assessment.evidence, 50).map(get),
		criteria: Object.fromEntries(
			((assessment.criteria as Criterion[] | undefined) ?? []).map((value) => [
				value.criterion_id,
				evidence(value.evidence, 20).map(get),
			]),
		),
	};
}

export function projectAssessments(status: Row, assessments: Row[], options: AssessmentOptions): void {
	const items = normalizeAssessments(assessments, options.phase);
	if (!items.length) return;
	check(
		isAbsolute(options.phaseDir) && statusDirectory(options.phaseDir),
		"Assessment phase directory is unavailable",
	);
	check(
		options.meta.schema_version === 1 && !options.meta.archived && !options.meta.archive_ref,
		"Archived or invalid assessment phase",
	);
	check(
		typeof options.timestamp === "string" &&
			/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(options.timestamp) &&
			Number.isFinite(Date.parse(options.timestamp)),
		"Invalid assessment timestamp",
	);
	const phase = phaseId(options.phase);
	const session = status.session;
	check(isPlainObject(session) && isPlainObject(status.plans), "Invalid phase status");
	const revision = session.revision ?? 0;
	check(
		typeof revision === "number" &&
			Number.isSafeInteger(revision) &&
			revision >= 0 &&
			revision + items.length <= Number.MAX_SAFE_INTEGER,
		"Invalid assessment revision",
	);
	// Reuse the full status schema check without applying its separate clear-dirty projection.
	previewDirtyClear(JSON.stringify(status), phase, revision);
	const { plans, declHash, sharedHash } = parsePlans(options);
	check(
		status.plan_shared_hash == null || status.plan_shared_hash === sharedHash,
		"Shared PLAN changed. Run phase_sync_plan before assessment.",
	);
	const whole = sha256Hex(options.planText);
	const updated: Record<string, Row> = Object.fromEntries(
		Object.entries(status.plans).map(([key, entry]) => [planId(key, phase), structuredClone(entry as Row)]),
	);
	const version = evidenceVersioner(options);
	for (const item of items) {
		const id = String(item.plan);
		const declared = plans.get(id);
		check(declared, "Undeclared assessment plan");
		const existing = updated[id] ?? {};
		const current: Row = isPlainObject(existing.assessment) ? existing.assessment : {};
		const { codeExists, derivationExists } = specialist(options, id);
		const criteria = item.criteria as Criterion[] | undefined;
		check(
			criteria?.every((c) => declared.criteria.includes(c.criterion_id)) !== false,
			"Unknown assessment criterion",
		);
		if (item.provisional === undefined) {
			check(
				current.provisional === undefined && !current.reviewed_by && !codeExists && !derivationExists,
				"Assessment finality is locked for a specialist plan",
			);
		}
		if (item.provisional === false && (codeExists || derivationExists)) {
			const matches =
				codeExists && derivationExists
					? criteria?.every((c) => c.reviewed_by !== undefined) &&
						criteria.some((c) => c.reviewed_by === item.reviewed_by)
					: item.reviewed_by === (codeExists ? reviewers[0] : reviewers[1]);
			check(matches, "Assessment reviewer does not match plan artifacts");
		}
		const acceptance = existing.acceptance;
		if (isPlainObject(acceptance)) {
			const hashChanged =
				existing.plan_hash != null && existing.plan_hash !== declared.hash && existing.plan_hash !== whole;
			if (hashChanged) {
				acceptance.stale = true;
				acceptance.stale_reason = "plan_changed";
			}
			if (acceptance.accepted_by_user === true) acceptance.stale = true;
		}
		const assessment = {
			status: item.status,
			source: item.source,
			evidence: item.evidence,
			updated_at: options.timestamp,
			...(item.provisional !== undefined ? { provisional: item.provisional } : {}),
			...(item.reviewed_by !== undefined ? { reviewed_by: item.reviewed_by } : {}),
			...(criteria ? { criteria } : {}),
			evidence_versions: evidenceVersions(item, options.timestamp, version),
		};
		updated[id] = { ...existing, plan_hash: declared.hash, assessment };
	}
	const next = {
		...status,
		plans: updated,
		plan_decl_hash: declHash,
		plan_shared_hash: sharedHash,
		session: { ...session, revision: revision + items.length },
	};
	check(
		Buffer.byteLength(JSON.stringify(next, null, 2)) + 1 <= 4 * 1024 * 1024,
		"Projected assessment status is too large",
	);
	Object.assign(status, next);
}

export interface AssessmentReadiness {
	ready: boolean;
	state: string;
	needsRecheck: boolean;
	evidenceVersionState: string | null;
	details: string[];
}

function sameEvidenceVersion(stored: unknown, current: Row) {
	if (!isPlainObject(stored) || stored.entry !== current.entry) return false;
	if (stored.kind === "missing") return true;
	if (stored.kind !== current.kind) return false;
	switch (stored.kind) {
		case "file":
			return typeof stored.sha256 === "string" && stored.sha256 === current.sha256;
		case "dir":
			return typeof stored.manifest_sha256 === "string" && stored.manifest_sha256 === current.manifest_sha256;
		case "url":
			return typeof stored.ref === "string" && stored.ref === current.ref;
		case "observation":
			return typeof stored.digest === "string" && stored.digest === current.digest;
		default:
			return false;
	}
}

export function assessmentReadiness(entry: Row, plan: string, options: AssessmentOptions): AssessmentReadiness {
	const response = (state: string, fields: Partial<AssessmentReadiness> = {}): AssessmentReadiness => ({
		ready: false,
		state,
		needsRecheck: false,
		evidenceVersionState: null,
		details: [],
		...fields,
	});
	const assessment = entry.assessment;
	if (!isPlainObject(assessment) || typeof assessment.status !== "string" || !codes.includes(assessment.status))
		return response("missing");
	if (assessment.stale === true) return response("stale");
	if (assessment.status === "fail") return response("fail");
	if (assessment.provisional === true) return response("provisional");
	if (assessment.status !== "pass") return response("inconclusive");
	if (
		(assessment.provisional != null && assessment.provisional !== false) ||
		(assessment.provisional === false &&
			(typeof assessment.reviewed_by !== "string" || !reviewers.includes(assessment.reviewed_by)))
	)
		return response("unreviewed");
	if (!Array.isArray(assessment.evidence) || !assessment.evidence.length) return response("missing_evidence");

	const recorded = assessment.evidence_versions;
	const legacyVersion = recorded == null;
	const criteria = Array.isArray(assessment.criteria) ? assessment.criteria : [];
	const getEvidence = evidenceVersioner(options);
	const staleEvidence = () =>
		response("evidence_stale", {
			needsRecheck: true,
			evidenceVersionState: "stale",
			details: ["Assessment evidence changed or could not be verified locally."],
		});
	if (!legacyVersion) {
		try {
			const snapshot = Array.isArray(recorded) ? { evidence: recorded, criteria: {} } : recorded;
			check(isPlainObject(snapshot) && Array.isArray(snapshot.evidence), "Invalid assessment snapshot");
			const groups = snapshot.criteria ?? {};
			check(
				isPlainObject(groups) && Object.keys(groups).length === criteria.length,
				"Invalid criterion evidence groups",
			);
			const unchanged = (entries: unknown, versions: unknown, limit: number) => {
				const current = evidence(entries, limit);
				return (
					Array.isArray(versions) &&
					versions.length === current.length &&
					current.every((reference, index) => sameEvidenceVersion(versions[index], getEvidence(reference)))
				);
			};
			if (
				!unchanged(assessment.evidence, snapshot.evidence, 50) ||
				!criteria.every(
					(item) =>
						isPlainObject(item) &&
						typeof item.criterion_id === "string" &&
						unchanged(item.evidence, groups[item.criterion_id], 20),
				)
			)
				return staleEvidence();
		} catch {
			return staleEvidence();
		}
	}

	const evidenceVersionState = legacyVersion ? "legacy" : "current";
	let declared: { hash: string; criteria: string[] } | undefined;
	try {
		declared = parsePlans(options).plans.get(planId(plan, phaseId(options.phase)));
	} catch {
		return response("plan_changed", { evidenceVersionState });
	}
	if (!declared || (entry.plan_hash != null && entry.plan_hash !== declared.hash))
		return response("plan_changed", { evidenceVersionState });
	if (criteria.length) {
		const failures: string[] = [];
		for (const id of declared.criteria) {
			const matches = criteria.filter((item) => isPlainObject(item) && item.criterion_id === id);
			try {
				const item = matches[0];
				check(matches.length === 1 && item?.status === "pass", "No passing criterion");
				check(
					evidence(item.evidence, 20).every((reference) => getEvidence(reference).verified === true),
					"Unverified criterion evidence",
				);
			} catch {
				failures.push(`${id}: missing, non-passing, or unverifiable criterion evidence`);
			}
		}
		if (failures.length) return response("criteria_unmet", { evidenceVersionState, details: failures });
	}
	if (legacyVersion || !criteria.length)
		return response("legacy_needs_recheck", {
			ready: true,
			needsRecheck: true,
			evidenceVersionState,
			details: ["Legacy assessment lacks versioned evidence or criterion coverage."],
		});
	return response("final_pass", { ready: true, evidenceVersionState });
}
