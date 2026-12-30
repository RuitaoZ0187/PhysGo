// Repository-local, read-only projection of PhysGo 1.1.0 status_ops. A descriptor
// is not a frozen review_snapshot and confers no acceptance or write authority.
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { existsSync, lstatSync, readdirSync, readFileSync } from "../engine/files.ts";
import { isPlainObject } from "./contract.ts";
import { document, phaseDirectories, phaseDocuments, type Row, record } from "./repository-plan.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

interface Options {
	readonly status?: Row;
	readonly includedMembers?: readonly string[];
	readonly allowRoot?: (dir: string) => boolean;
	readonly overlay?: ReadonlyMap<string, string>;
}
interface ClosePayload {
	summaryTitle: string;
	summaryMd: string;
	entry?: string;
	scope: readonly string[];
}
function check(ok: unknown): asserts ok {
	if (!ok) throw new Error("Incomplete or unsafe review scope");
}
const hash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const roles = new Map<string, [string, string[]]>([
	[
		"state.json",
		["state_v2", ["state_schema_version", "current_synthesis", "history_index", "legacy_migrations/legacy compat"]],
	],
	["STATE.md", ["state_mirror", ["5 fixed regions", "current_synthesis additive region"]]],
	["CONTEXT.md", ["context_timeline", ["event markers/ids", "index", "compression summaries", "archive pointers"]]],
	["PROJECT.md", ["governed", ["contract/narrative"]]],
	["ROADMAP.md", ["governed", ["phases"]]],
	["SERVERS.md", ["governed", ["servers"]]],
	["OVERLEAF.md", ["governed", ["overleaf"]]],
]);
const safe = (s: string) =>
	typeof s === "string" &&
	s.length > 0 &&
	s.length < 1024 &&
	s.trim() === s &&
	!/[\\:\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s) &&
	s
		.split("/")
		.every(
			(part) =>
				!!part &&
				!part.startsWith(".") &&
				!/(?:^|[-_. ])(?:private|secrets?|passwd|passwords?|credentials?|auth|cookies?|tokens?|api[-_]?key|id_(?:rsa|dsa|ecdsa|ed25519)|env|models(?:-store)?)(?:$|[-_. ])|\.(?:key|pem|p12|pfx)$/i.test(
					part,
				),
		);
// Historical assessments used workspace/work. Native assessments may use
// a phase-relative locator. Never resolve two different files by precedence.
function evidencePath(root: string, dir: string, path: string) {
	check(safe(path) && !path.split("/").includes("raw"));
	if (!path.startsWith("work/")) return path;
	const local = `${dir}/${path}`;
	if (!existsSync(join(root, local))) return path;
	check(!existsSync(join(root, path)));
	return local;
}
export function assertUnambiguousEvidence(base: string, phase: string, assessments: readonly Row[]) {
	if (!assessments.length) return;
	const p = phaseDirectories(base).find((p) => p.phaseId === phase);
	check(p && safe(p.dirName));
	const dir = `PhysGo/phases/${p.dirName}`;
	let n = 0;
	for (const item of assessments) {
		const criteria = item.criteria ?? [];
		check(Array.isArray(criteria));
		for (const source of [item, ...criteria]) {
			check(isPlainObject(source) && Array.isArray(source.evidence));
			for (const e of source.evidence) {
				check(++n <= 512 && typeof e === "string");
				const rel = e.trim().split("#")[0].replace(/\/$/, "");
				if (rel.startsWith("work/")) evidencePath(dirname(base), dir, rel);
			}
		}
	}
}
function loadPlan(base: string, phase: string, plan: string, o: Options) {
	check(
		basename(base) === "PhysGo" &&
			normalizePhaseNumber(phase) === phase &&
			normalizePlanKey(plan) === plan &&
			plan.startsWith(`${phase}-`),
	);
	check(!o.allowRoot || o.allowRoot(base));
	const p = phaseDirectories(base).find((p) => p.phaseId === phase);
	check(p && safe(p.dirName));
	check(!o.allowRoot || o.allowRoot(join(base, "phases", p.dirName)));
	const docs = phaseDocuments(base, p);
	const text = docs.plans.get(plan)?.content;
	check(docs.valid && docs.file && text);
	const sectionHash = hash(
		text
			.split("\n")
			.map((l) => l.trimEnd())
			.join("\n")
			.trimEnd(),
	);
	return { sectionHash, docs, dir: `PhysGo/phases/${p.dirName}` };
}
export function planSectionHash(base: string, phase: string, plan: string, options: Options = {}) {
	return loadPlan(base, phase, plan, options).sectionHash;
}
interface Capture {
	members: Map<string, { value: Buffer; mode: number; sha256: string }>;
	evidence: Map<string, string>;
}
function safeAdditional(rel: string) {
	return (
		safe(rel) &&
		!rel.startsWith("~") &&
		!rel
			.split("/")
			.some(
				(part) =>
					part.trim() !== part ||
					/^(?:raw|node_modules|state|sessions?|logs?|cache|config|settings|accounts?|wallet|backup|keys?|ssh|gnupg)([._-]|$)|(?:^|[-_. ])(?:keys?|oauth|access[-_]?key|password|passphrase|bearer|apikey|credentials?|auth|token|secrets?|private)(?:$|[-_. ])|\.(?:db|sqlite[3]?|kdbx|keystore|p8|jks|ppk)$/i.test(
						part,
					),
			)
	);
}
function collect(base: string, phase: string, plan: string, o: Options, capture?: Capture) {
	const root = dirname(base);
	const { sectionHash, docs, dir } = loadPlan(base, phase, plan, o);
	const status = o.status ?? docs.status;
	if (status !== undefined) check(isPlainObject(status) && isPlainObject(status.plans));
	const overlay = o.overlay ?? new Map<string, string>();
	const allowed = ["state.json", "STATE.md", "CONTEXT.md"];
	const files = new Map<string, { sha256: string; bytes: number }>();
	let total = 0;
	function read(rel: string) {
		check(safe(rel));
		const previous = files.get(rel);
		if (previous) return previous;
		const file = join(root, rel);
		check(!o.allowRoot || o.allowRoot(dirname(file)));
		const stat = lstatSync(file);
		check(stat.isFile() && stat.size <= 16 * 1024 * 1024 && stat.mode & 0o444);
		const local = rel.startsWith("PhysGo/") ? rel.slice(7) : "";
		const replacement = allowed.includes(local) ? overlay.get(local) : undefined;
		const size = replacement === undefined ? stat.size : Buffer.byteLength(replacement);
		check(files.size < 256 && size <= 16 * 1024 * 1024 && total + size <= 64 * 1024 * 1024);
		const value = replacement === undefined ? readFileSync(file) : Buffer.from(replacement);
		const after = lstatSync(file);
		check(
			stat.dev === after.dev &&
				stat.ino === after.ino &&
				stat.ctimeMs === after.ctimeMs &&
				stat.mtimeMs === after.mtimeMs &&
				size === value.length,
		);
		total += value.length;

		const meta = { sha256: hash(value), bytes: value.length };
		capture?.members.set(rel, { value, mode: stat.mode & 0o777, sha256: meta.sha256 });
		files.set(rel, meta);
		return meta;
	}
	const present = (rel: string) => existsSync(join(root, rel));
	const governed = Array.from(roles.keys(), (s) => `PhysGo/${s}`).filter(present);
	const standard =
		!governed.includes("PhysGo/PROJECT.md") ||
		!/^\s*-\s*mode\s*:\s*free\s*$/m.test(document(base, "PROJECT.md", true));
	const complete = ["PROJECT.md", ...allowed, ...(standard ? ["ROADMAP.md"] : [])].every((f) =>
		governed.includes(`PhysGo/${f}`),
	);
	const phaseFiles = ["PLAN.md", "CONTEXT.md", "SUMMARY.md", "DISCUSSION.md"]
		.map((s) => `${dir}/${phase}-${s}`)
		.filter(present);
	const discussions = readdirSync(docs.dir).filter(
		(n) => (n.startsWith(`${phase}-DISCUSSION`) || n.startsWith("DISCUSSION")) && n.endsWith(".md"),
	);
	check(discussions.length <= 100);
	const scope = [...new Set([...governed, ...phaseFiles, ...discussions.map((n) => `${dir}/${n}`)])].sort();
	// review_snapshot.canonical_review_scope is narrower than the descriptive
	// status_ops scope. In particular dated discussion indexes are not inputs.
	const snapshotScope = complete
		? [
				...new Set([
					...governed.filter((r) => standard || r !== "PhysGo/ROADMAP.md"),
					...phaseFiles,
					`${dir}/${docs.file}`,
				]),
			].sort()
		: [];
	const members = scope.map((path) => {
		const local = path.slice(7);
		const role = roles.get(local);
		const name = basename(path);
		const [authority, objects] =
			role ??
			(name.endsWith("-PLAN.md")
				? ["phase_plan", ["phase plan"]]
				: name.endsWith("-CONTEXT.md")
					? ["phase_context", ["phase context"]]
					: name.endsWith("-SUMMARY.md")
						? ["phase_summary", ["phase summary"]]
						: ["phase_discussion_index", ["discussion thin index"]]);
		return {
			path,
			read_only: true,
			exists: true,
			...read(path),
			authority,
			objects,
			part7_related: allowed.includes(local) || path.startsWith(`${dir}/`),
		};
	});
	const descriptor = {
		schema_version: 1,
		read_only: true,
		write_authority: false,
		attestation_write: false,
		write_paths: [],
		phase,
		plan,
		scope,
		members,
		semantic_only: true,
		deterministic_checks_owner: "health/sync-state",
		notes: ["descriptor is read-only; semantic review never writes attestation or state files"],
	};
	const memberHashes = members.map(({ path, authority, part7_related, sha256, bytes }) => {
		const provider =
			part7_related && (authority !== "phase_discussion_index" || path === `${dir}/${phase}-DISCUSSION.md`);
		return {
			path,
			sha256,
			bytes,
			exists: true,
			source: provider ? "part7_provider" : "canonical_a3",
			role: !provider
				? "canonical_scope_member"
				: ["phase_context", "phase_summary", "phase_plan"].includes(authority)
					? "phase_artifact"
					: authority,
		};
	});
	function inputs() {
		const h = createHash("sha256").update(`phy-content-review-inputs-v1\nsection:${sectionHash}\n`);
		const plans = record(status?.plans);
		const matching = Object.keys(plans).filter((k) => normalizePlanKey(k) === plan);
		check(matching.length <= 1 && (!matching.length || (matching[0] === plan && isPlainObject(plans[plan]))));
		const assessment = record(plans[plan]).assessment;
		let count = 0;
		function evidence(items: unknown, versions: unknown) {
			check(Array.isArray(items) && items.length > 0);
			if (versions !== undefined) check(Array.isArray(versions) && versions.length === items.length);
			for (const [index, e] of items.entries()) {
				check(
					++count <= 512 && typeof e === "string" && e.length <= 2000 && !!e.trim() && !/[\p{Cc}\p{Cf}]/u.test(e),
				);
				h.update(`entry:${e}\n`);
				const raw = e.trim();
				if (/^(obs|observation):/.test(raw)) {
					const body = raw
						.slice(raw.indexOf(":") + 1)
						.trim()
						.normalize("NFKC")
						.toLowerCase();
					check(
						!/^(none|n\/a|na|无|待定|tbd|todo|unknown|pending|待补|待确认|未知)$/.test(body) &&
							(body.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 2,
					);
				} else if (raw.startsWith("url:") || /^https?:\/\//i.test(raw)) {
					const value = e.replace(/^url:/, "");
					check(/^https?:\/\//i.test(value) && !/[\s\\]/.test(value) && !value.split("/")[2]?.includes("@"));
					const url = new URL(value);
					check(url.hostname?.split(".").every((l) => /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i.test(l)));
				} else {
					const rel = evidencePath(root, dir, raw.split("#")[0]);
					check(
						safe(rel) &&
							!rel.split("/").includes("raw") &&
							(scope.includes(rel) || rel.startsWith("work/") || rel.startsWith(`${dir}/work/`)),
					);
					if (Array.isArray(versions)) {
						const version = record(versions[index]);
						check(version.entry === e && version.kind === "file" && version.path === rel);
					}
					if (capture) {
						check(scope.includes(rel) || safeAdditional(rel));
						capture.evidence.set(e, rel);
					}
					h.update(`file:${read(rel).sha256}\n`);
				}
			}
		}
		if (assessment != null) {
			check(isPlainObject(assessment));
			const versions = record(assessment.evidence_versions);
			evidence(assessment.evidence, versions.evidence);
			if (assessment.criteria != null) {
				check(Array.isArray(assessment.criteria) && assessment.criteria.length <= 256);
				for (const c of assessment.criteria) {
					check(isPlainObject(c));
					evidence(c.evidence, record(versions.criteria)[String(c.criterion_id)]);
				}
			}
		}
		for (const rel of snapshotScope) h.update(`scope:${rel}:${read(rel).sha256}\n`);
		return h.digest("hex");
	}
	return { descriptor, memberHashes, scope, sectionHash, snapshotScope, inputs, read, complete, dir, status };
}
// Freeze exactly the bytes hashed by the scope pass. Includes never augment
// the implicit content-review hash or expand the host's read authorization.
export function readSnapshotInputs(
	base: string,
	phase: string,
	plan: string,
	include: readonly string[],
	allowRoot?: (dir: string) => boolean,
) {
	check(Array.isArray(include) && include.length <= 256);
	const capture: Capture = { members: new Map(), evidence: new Map() };
	const result = collect(base, phase, plan, { allowRoot }, capture);
	check(result.complete);
	const { snapshotScope: canonical, sectionHash, dir, status } = result;
	const inputsHash = result.inputs();
	const included = [...new Set(include.filter((rel) => !canonical.includes(rel)))];
	check(canonical.length + included.length <= 256);
	for (const rel of included) {
		check(safeAdditional(rel));
		result.read(rel);
	}
	const assessment = record(record(status?.plans)[plan]).assessment;
	return { ...capture, canonical, included, sectionHash, inputsHash, dir, assessment };
}
export function reviewScopeDescriptor(base: string, phase: string, plan: string, options: Options = {}) {
	return collect(base, phase, plan, options).descriptor;
}
export function canonicalReviewScope(base: string, phase: string, plan: string, options: Options = {}) {
	return collect(base, phase, plan, options).scope;
}
export function contentReviewInputsHash(base: string, phase: string, plan: string, options: Options = {}) {
	return collect(base, phase, plan, options).inputs();
}
export function reviewScope(base: string, phase: string, plan: string, options: Options = {}) {
	const { descriptor, memberHashes, scope, sectionHash, snapshotScope, inputs, read, complete } = collect(
		base,
		phase,
		plan,
		options,
	);
	check(complete);
	const inputsHash = inputs();
	function closePayloadHash(payload: ClosePayload) {
		const { summaryTitle, summaryMd, entry = "", scope: paths } = payload;
		check(Array.isArray(paths) && paths.length > 0 && paths.length <= 256 && new Set(paths).size === paths.length);
		check(typeof summaryTitle === "string" && typeof summaryMd === "string" && typeof entry === "string");
		const h = createHash("sha256").update(
			`phy-close-payload-v2\ninputs:${inputsHash}\nsummary_title:${summaryTitle}\nsummary_md:${summaryMd}\nentry:${entry}\n`,
		);
		for (const rel of [...paths].sort()) {
			check(
				scope.includes(rel) ||
					snapshotScope.includes(rel) ||
					(options.includedMembers?.includes(rel) && safeAdditional(rel)),
			);
			h.update(`scope:${rel}:${read(rel).sha256}\n`);
		}
		return h.digest("hex");
	}
	return { descriptor, scope, sectionHash, memberHashes, inputsHash, snapshotScope, closePayloadHash };
}
export function closePayloadHash(
	base: string,
	phase: string,
	plan: string,
	payload: ClosePayload,
	options: Options = {},
) {
	return reviewScope(base, phase, plan, options).closePayloadHash(payload);
}
