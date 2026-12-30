// In-memory, read-only PhysGo 1.1.0 snapshot projection. Lifecycle operations,
// lock ownership and permission to publish this projection belong to the caller.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { isPlainObject } from "./contract.ts";
import { type Row, record } from "./repository-plan.ts";
import { readSnapshotInputs } from "./repository-scope.ts";

type Payload = { summary_title: string; summary_md: string; entry: string };
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
function check(ok: unknown): asserts ok {
	if (!ok) throw new Error("Invalid or unsafe review snapshot");
}
// Python sorts Unicode scalars, including numeric-looking object keys.
const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
function canonical(value: unknown, depth = 0): string {
	check(depth <= 64);
	if (Array.isArray(value)) return `[${value.map((v) => canonical(v, depth + 1)).join(",")}]`;
	if (isPlainObject(value))
		return `{${Object.keys(value)
			.sort(compare)
			.map((k) => `${canonical(k, depth + 1)}:${canonical(value[k], depth + 1)}`)
			.join(",")}}`;
	check(
		value === null ||
			typeof value === "boolean" ||
			Number.isSafeInteger(value) ||
			(typeof value === "string" && !/\p{Cs}/u.test(value)),
	);
	return JSON.stringify(value);
}
const digest = (value: unknown) => sha(canonical(value));
export function snapshotDigest(manifest: Row): string {
	const { snapshot_sha256: _, ...body } = manifest;
	return digest(body);
}
export function snapshotId(manifest: Row): string {
	const fields: Row = {};
	for (const key of [
		"phase",
		"plan",
		"canonical_members",
		"included_members",
		"close_text_sha256",
		"assessment_projection_hash",
		"content_review_inputs_hash",
		"evidence_manifest",
		"coverage_policy_version",
	])
		fields[key] = manifest[key] ?? null;
	const files = manifest.files ?? [];
	check(Array.isArray(files));
	fields.file_hashes = files
		.filter(isPlainObject)
		.map((f) => ({ relpath: f.relpath ?? null, sha256: f.sha256 ?? null, bytes: f.bytes ?? null }));
	return `rs-${digest(fields).slice(0, 16)}`;
}
const transient = new Set(["updated_at", "recorded_at", "reviewed_at", "created_at", "committed_at", "stale"]);
function strip(value: unknown, depth = 0): unknown {
	check(depth <= 64);
	if (Array.isArray(value)) return value.map((v) => strip(v, depth + 1));
	if (isPlainObject(value))
		return Object.fromEntries(
			Object.entries(value)
				.filter(([key]) => !transient.has(key))
				.map(([key, v]) => [key, strip(v, depth + 1)]),
		);
	return value;
}
export function assessmentProjectionHash(assessment: unknown): string {
	const projection: Row = {};
	if (isPlainObject(assessment))
		for (const key of [
			"status",
			"source",
			"evidence",
			"criteria",
			"provisional",
			"reviewed_by",
			"evidence_versions",
		]) {
			if (Object.hasOwn(assessment, key)) projection[key] = strip(assessment[key]);
		}
	return digest(projection);
}
export function closeTextHashes(payload: Payload) {
	const { summary_title, summary_md, entry } = payload;
	check(
		[summary_title, summary_md, entry].every(
			(s) => typeof s === "string" && Buffer.byteLength(s) <= 16 * 1024 * 1024,
		),
	);
	return {
		summary_title: sha(summary_title),
		summary_md: sha(summary_md),
		entry: sha(entry),
		combined: digest({ summary_title, summary_md, entry }),
	};
}
const secretText =
	/(?:api[-_ ]?key|client[-_ ]?secret|password|authorization|access[-_ ]?token)\s*[:=]\s*\S|(?:sk-|ghp_|github_pat_)[\w-]{12,}/iu;
function versionIndex(assessment: Row, seen: ReadonlyMap<string, number>, paths: ReadonlyMap<string, string>) {
	const versions = assessment.evidence_versions;
	const index = new Map<string, Row>();
	function add(items: unknown) {
		if (items === undefined || items === null) return;
		check(Array.isArray(items));
		for (const item of items) {
			check(isPlainObject(item) && typeof item.entry === "string");
			const name = item.entry;
			check(seen.has(name));
			const path = paths.get(name);
			const kind = path ? "file" : /^(obs|observation):/.test(name.trim()) ? "observation" : "url";
			check(item.kind === kind);
			// Only echo fields produced by the assessment engine. Extra status data
			// must not become visible via the returned snapshot manifest.
			for (const [key, v] of Object.entries(item)) {
				switch (key) {
					case "entry":
					case "kind":
						break;
					case "path":
						check(path && v === path);
						break;
					case "anchor":
						check(path && v === name.split("#").slice(1).join("#"));
						break;
					case "ref":
						check(kind === "url" && v === name.replace(/^url:/, ""));
						break;
					case "size":
						check(path && Number.isSafeInteger(v));
						break;
					case "sha256":
					case "digest":
					case "version":
						check(typeof v === "string" && /^[0-9a-f]{64}$/u.test(v));
						break;
					case "resolvable":
					case "fetched":
					case "verified":
						check(typeof v === "boolean");
						break;
					case "verification_level":
						check(v === "recorded" || v === "digest" || v === "resolvable");
						break;
					default:
						throw new Error("Unrecognized evidence version field");
				}
			}
			index.set(name, item);
		}
	}
	if (Array.isArray(versions)) add(versions);
	else if (versions != null) {
		check(isPlainObject(versions));
		add(versions.evidence);
		for (const list of Object.values(record(versions.criteria))) add(list);
	}
	return Object.fromEntries(index);
}
export function buildSnapshot(
	base: string,
	phase: string,
	plan: string,
	payload: Payload,
	include: string[],
	now: string,
	allowRoot?: (dir: string) => boolean,
): { manifest: Row; files: Map<string, Buffer> } {
	check(typeof now === "string" && now.length > 0 && now.length < 100 && Number.isFinite(Date.parse(now)));
	const close = closeTextHashes(payload);
	const input = readSnapshotInputs(base, phase, plan, include, allowRoot);
	const { members, evidence, canonical: core, included, dir } = input;
	const assessment = record(input.assessment);
	const files = new Map<string, Buffer>();
	let total = 0;
	function freeze(path: string, data: Buffer) {
		total += data.length;
		check(total <= 64 * 1024 * 1024 && !files.has(path));
		files.set(path, data);
	}
	// The existing manifest already binds these exact strings. Keep the optional
	// original alongside the evidence so another session can reuse the reviewed text.
	check(!Object.values(payload).some((value) => secretText.test(value)));
	freeze("frozen/close.json", Buffer.from(JSON.stringify(payload)));
	const records = [...core.sort(compare), ...included.sort(compare)].map((relpath) => {
		const item = members.get(relpath);
		check(item);
		freeze(`frozen/scope/${relpath}`, item.value);
		return { relpath, bytes: item.value.length, sha256: item.sha256, kind: "file", mode: item.mode };
	});
	const entries: Row[] = [];
	const seen = new Map<string, number>();
	function add(scope: string, locators: unknown) {
		check(Array.isArray(locators));
		for (const locator of locators) {
			check(
				typeof locator === "string" && locator.length <= 1024 && entries.length < 500 && !secretText.test(locator),
			);
			const index = entries.length;
			const rel = evidence.get(locator);
			const kind = rel ? "file" : /^(obs|observation):/.test(locator.trim()) ? "observation" : "url";
			if (kind === "url") {
				const url = new URL(locator.replace(/^url:/, ""));
				for (const key of url.searchParams.keys())
					check(
						!/(?:^|[-_. ])(?:auth(?:orization)?|credentials?|(?:access|refresh)?tokens?|(?:api)?keys?|secrets?|passwords?|passwd|signature|cookies?|private|env|models)(?:$|[-_. ])/iu.test(
							key,
						),
					);
			}
			const entry: Row = { index, scope, locator, kind, frozen: null };
			entries.push(entry);
			if (seen.has(locator)) {
				entry.duplicate_of = seen.get(locator);
				continue;
			}
			seen.set(locator, index);
			if (!rel) continue;
			const item = members.get(rel);
			check(item);
			const member = basename(rel);
			const safe = member.replace(/[^A-Za-z0-9._-]/gu, "_");
			const frozen_path = `frozen/evidence/${index}-${item.sha256.slice(0, 12)}/${safe}`;
			freeze(frozen_path, item.value);
			entry.files = [{ member, frozen_path, sha256: item.sha256, bytes: item.value.length }];
			entry.frozen = true;
		}
	}
	add("evidence", assessment.evidence ?? []);
	if (Array.isArray(assessment.criteria))
		for (const c of assessment.criteria) {
			check(isPlainObject(c) && typeof c.criterion_id === "string");
			add(c.criterion_id, c.evidence);
		}
	const optional = ["PhysGo/OVERLEAF.md", "PhysGo/SERVERS.md", `${dir}/${phase}-DISCUSSION.md`];
	const manifest: Row = {
		schema_version: 1,
		phase,
		plan,
		canonical_members: core,
		included_members: included,
		optional_presence: Object.fromEntries(optional.map((path) => [path, core.includes(path)])),
		files: records,
		frozen_files: records.map((r) => r.relpath).sort(compare),
		plan_section_hash: input.sectionHash,
		assessment_projection_hash: assessmentProjectionHash(assessment),
		content_review_inputs_hash: input.inputsHash,
		evidence_versions: versionIndex(assessment, seen, evidence),
		evidence_manifest: { entries, schema: "physgo-review-evidence-manifest-v1" },
		close_text_sha256: close,
		created_at: now,
		coverage_policy_version: "v1",
	};
	manifest.snapshot_id = snapshotId(manifest);
	manifest.snapshot_sha256 = snapshotDigest(manifest);
	const bytes = Buffer.from(`${canonical(manifest)}\n`);
	check(bytes.length <= 4 * 1024 * 1024 && files.size <= 500);
	files.set("manifest.json", bytes);
	files.set("status.json", Buffer.from('{"status":"active"}\n'));
	return { manifest, files };
}
