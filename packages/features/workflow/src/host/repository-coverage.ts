import { basename, dirname, isAbsolute, join } from "node:path";
import { lstatSync, readFileSync, realpathSync } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { canonicalJson, isPlainObject } from "./contract.ts";
import { objectFile, phaseDirectories, type Row } from "./repository-plan.ts";
import { reviewScope } from "./repository-scope.ts";
import { assessmentProjectionHash, closeTextHashes, snapshotDigest, snapshotId } from "./repository-snapshot.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

const ID = /^rs-[0-9a-f]{16}$/u;
const HASH = /^[0-9a-f]{64}$/u;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 500;
const CLOSE_FIELDS = ["summary_title", "summary_md", "entry", "combined"] as const;
const REQUIRED = [
	"schema_version",
	"snapshot_id",
	"phase",
	"plan",
	"canonical_members",
	"included_members",
	"optional_presence",
	"files",
	"frozen_files",
	"plan_section_hash",
	"assessment_projection_hash",
	"content_review_inputs_hash",
	"evidence_versions",
	"evidence_manifest",
	"close_text_sha256",
	"created_at",
	"coverage_policy_version",
	"snapshot_sha256",
];
const secretName =
	/(?:^|[-_. ])(?:private|secrets?|passwd|passwords?|credentials?|auth|cookies?|tokens?|api[-_]?key|id_(?:rsa|dsa|ecdsa|ed25519)|env|models(?:-store)?)(?:$|[-_. ])|\.(?:key|pem|p12|pfx)$/iu;
const secretText =
	/(?:api[-_ ]?key|client[-_ ]?secret|password|authorization)\s*[:=]\s*\S|(?:sk-|ghp_|github_pat_)[\w-]{12,}/iu;
type CloseText = { summary_title: string; summary_md: string; entry: string };
type Options = {
	status?: Row;
	overlay?: ReadonlyMap<string, string>;
	payload?: CloseText;
	previewSnapshot?: Row;
};

class CoverageError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}
function check(ok: unknown, message: string, code = "content_review_coverage_required"): asserts ok {
	if (!ok) throw new CoverageError(code, message);
}
const stale = "review_snapshot_stale";
const hash = (value: unknown): value is string => typeof value === "string" && HASH.test(value);
const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
const own = (value: Row, keys: readonly string[]) =>
	Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function safeRelative(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 1024 &&
		value.trim() === value &&
		!/[\\:\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) &&
		value.split("/").every((part) => part && !part.startsWith(".") && !part.startsWith("~") && !secretName.test(part))
	);
}
function itemList(value: unknown): string[] {
	check(
		Array.isArray(value) && value.length <= MAX_FILES && value.every(safeRelative),
		"Invalid snapshot member list",
	);
	check(new Set(value).size === value.length, "Duplicate snapshot member");
	return value;
}

function readFile(path: string, limit: number, code = "content_review_coverage_required"): Buffer {
	try {
		const before = lstatSync(path);
		check(
			before.isFile() && before.nlink === 1 && before.size <= limit && (before.mode & 0o444) !== 0,
			"Snapshot file is unsafe or too large",
		);
		check(realpathSync(path) === path, "Snapshot file path is not canonical");
		const bytes = readFileSync(path);
		const after = lstatSync(path);
		check(
			bytes.length === before.size &&
				after.size === before.size &&
				before.dev === after.dev &&
				before.ino === after.ino &&
				before.mtimeMs === after.mtimeMs &&
				before.ctimeMs === after.ctimeMs,
			"Snapshot file changed while reading",
		);
		return bytes;
	} catch {
		throw new CoverageError(code, "Snapshot file is missing, unsafe, or unreadable");
	}
}
// JSON.parse accepts duplicate keys; reject them before trusting authorization fields.
function rejectDuplicateKeys(text: string) {
	const levels: (Set<string> | null)[] = [];
	for (const token of text.matchAll(/("(?:[^"\\]|\\.)*")\s*:|"(?:[^"\\]|\\.)*"|[{}[\]]/gu)) {
		if (token[1]) {
			const level = levels.at(-1);
			const key = JSON.parse(token[1]) as string;
			check(level && !level.has(key), "Duplicate snapshot JSON key");
			level.add(key);
		} else if (token[0] === "{" || token[0] === "[") {
			check(levels.length < 80, "Snapshot JSON is too deeply nested");
			levels.push(token[0] === "{" ? new Set() : null);
		} else if (token[0] === "}" || token[0] === "]") levels.pop();
	}
}
function readObject(path: string, limit: number): Row {
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(readFile(path, limit));
		const raw: unknown = JSON.parse(text);
		rejectDuplicateKeys(text);
		check(isPlainObject(raw), "Malformed snapshot JSON");
		return raw;
	} catch {
		throw new CoverageError("content_review_coverage_required", "Snapshot JSON is missing, unsafe, or unreadable");
	}
}
function validateBase(base: string, id: string) {
	check(typeof id === "string" && ID.test(id), "Invalid snapshot ID", stale);
	check(
		isAbsolute(base) && basename(base) === "PhysGo" && realpathSync(base) === base && lstatSync(base).isDirectory(),
		"Invalid PhysGo directory",
	);
}
function safeLocator(value: unknown): value is string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > 1024 ||
		/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) ||
		secretText.test(value)
	)
		return false;
	if (/^(?:observation|obs):/u.test(value)) return true;
	const target = value.startsWith("url:") ? value.slice(4) : value;
	if (/^https?:\/\//iu.test(target)) {
		try {
			const authority = /^https?:\/\/([^/?#]+)/iu.exec(target)?.[1];
			const parsed = new URL(target);
			return (
				!!authority &&
				!authority.includes("@") &&
				![...parsed.searchParams.keys()].some((key) => secretName.test(key))
			);
		} catch {
			return false;
		}
	}
	return safeRelative(target.split("#")[0].replace(/\/$/u, ""));
}

function safeVersion(entry: string, version: unknown) {
	if (
		!safeLocator(entry) ||
		!isPlainObject(version) ||
		version.entry !== entry ||
		!["file", "dir", "url", "observation", "missing"].includes(String(version.kind))
	)
		return false;
	return Object.entries(version).every(([key, value]) => {
		switch (key) {
			case "entry":
			case "kind":
				return true;
			case "path":
				return value === null || safeRelative(value);
			case "anchor":
				return value === entry.split("#").slice(1).join("#");
			case "ref":
				return version.kind === "url" && value === entry.replace(/^url:/u, "");
			case "size":
			case "files":
				return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
			case "sha256":
			case "manifest_sha256":
			case "digest":
			case "version":
				return value === null || hash(value);
			case "verified":
			case "resolvable":
				return typeof value === "boolean";
			case "fetched":
				return value === false;
			case "verification_level":
				return ["digest", "manifest", "unreadable", "recorded", "resolvable", "missing"].includes(String(value));
			default:
				return false;
		}
	});
}

type Image = { path: string; sha256: string; bytes: number };
function fileImage(path: string, row: Row): Image {
	check(
		typeof row.bytes === "number" &&
			Number.isSafeInteger(row.bytes) &&
			row.bytes >= 0 &&
			row.bytes <= MAX_FILE_BYTES &&
			hash(row.sha256),
		"Invalid frozen file record",
	);
	return { path, sha256: row.sha256, bytes: row.bytes };
}
function evidenceImages(value: unknown): Image[] {
	check(
		isPlainObject(value) &&
			own(value, ["schema", "entries"]) &&
			value.schema === "physgo-review-evidence-manifest-v1" &&
			Array.isArray(value.entries) &&
			value.entries.length <= MAX_FILES,
		"Invalid snapshot evidence manifest",
	);
	const first = new Map<string, number>();
	const images: Image[] = [];
	for (const [index, entry] of value.entries.entries()) {
		check(
			isPlainObject(entry) &&
				Object.keys(entry).every((key) =>
					["index", "scope", "locator", "kind", "frozen", "files", "duplicate_of"].includes(key),
				) &&
				entry.index === index &&
				typeof entry.scope === "string" &&
				(entry.scope === "evidence" || /^C\d+$/u.test(entry.scope)) &&
				safeLocator(entry.locator) &&
				["file", "dir", "url", "observation", "missing"].includes(String(entry.kind)),
			"Invalid evidence record",
		);
		const earlier = first.get(entry.locator);
		if (earlier !== undefined) {
			check(
				entry.duplicate_of === earlier && entry.frozen === null && entry.files === undefined,
				"Invalid evidence duplicate link",
			);
			continue;
		}
		first.set(entry.locator, index);
		check(entry.duplicate_of === undefined, "Unexpected evidence duplicate link");
		if (entry.kind !== "file" && entry.kind !== "dir") {
			check(entry.frozen === null && entry.files === undefined, "Non-file locator may not have frozen bytes");
			continue;
		}
		const files = entry.files ?? [];
		check(
			entry.frozen === true &&
				Array.isArray(files) &&
				files.length <= MAX_FILES &&
				(entry.kind !== "file" || files.length === 1),
			"Missing frozen evidence records",
		);
		for (const file of files) {
			check(
				isPlainObject(file) &&
					own(file, ["member", "frozen_path", "sha256", "bytes"]) &&
					safeRelative(file.member) &&
					hash(file.sha256),
				"Invalid frozen evidence member",
			);
			const leaf = file.member.replaceAll("/", "__").replace(/[^A-Za-z0-9._-]/gu, "_");
			const path = `frozen/evidence/${index}-${file.sha256.slice(0, 12)}/${leaf}`;
			check(file.frozen_path === path, "Invalid frozen evidence path");
			images.push(fileImage(path, file));
		}
	}
	return images;
}
function manifestImages(manifest: Row, id: string, directory?: string) {
	check(
		own(manifest, REQUIRED) &&
			manifest.schema_version === 1 &&
			manifest.snapshot_id === id &&
			manifest.coverage_policy_version === "v1" &&
			typeof manifest.phase === "string" &&
			/^\d{2,3}(?:\.\d{1,3}){0,4}$/u.test(manifest.phase) &&
			normalizePhaseNumber(manifest.phase) === manifest.phase &&
			typeof manifest.plan === "string" &&
			normalizePlanKey(manifest.plan) === manifest.plan &&
			manifest.plan.startsWith(`${manifest.phase}-`) &&
			!manifest.plan.endsWith("-00"),
		"Invalid snapshot manifest",
	);
	check(
		typeof manifest.created_at === "string" &&
			/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u.test(manifest.created_at) &&
			Number.isFinite(Date.parse(manifest.created_at)),
		"Invalid snapshot timestamp",
	);
	check(
		hash(manifest.snapshot_sha256) &&
			hash(manifest.plan_section_hash) &&
			hash(manifest.assessment_projection_hash) &&
			hash(manifest.content_review_inputs_hash),
		"Invalid snapshot digest",
	);
	check(
		isPlainObject(manifest.close_text_sha256) &&
			own(manifest.close_text_sha256, CLOSE_FIELDS) &&
			Object.values(manifest.close_text_sha256).every(hash),
		"Invalid close text digests",
	);

	const canonical = itemList(manifest.canonical_members);
	const included = itemList(manifest.included_members);
	const scope = [...canonical, ...included];
	check(
		canonical.length > 0 &&
			scope.length <= MAX_FILES &&
			new Set(scope).size === scope.length &&
			same(itemList(manifest.frozen_files), [...scope].sort()),
		"Inconsistent frozen scope",
	);
	const optional = manifest.optional_presence;
	check(
		isPlainObject(optional) &&
			Object.entries(optional).every(
				([path, present]) =>
					safeRelative(path) && typeof present === "boolean" && present === canonical.includes(path),
			),
		"Invalid optional member metadata",
	);
	check(Array.isArray(manifest.files) && manifest.files.length === scope.length, "Missing frozen scope file records");
	const images = manifest.files.map((row, index) => {
		check(
			isPlainObject(row) &&
				own(row, ["relpath", "bytes", "sha256", "kind", "mode"]) &&
				row.relpath === scope[index] &&
				row.kind === "file" &&
				typeof row.mode === "number" &&
				Number.isInteger(row.mode) &&
				row.mode >= 0 &&
				row.mode <= 0o777,
			"Invalid frozen scope file",
		);
		return fileImage(`frozen/scope/${scope[index]}`, row);
	});
	check(
		isPlainObject(manifest.evidence_versions) &&
			Object.entries(manifest.evidence_versions).every(([entry, version]) => safeVersion(entry, version)),
		"Invalid evidence version locators",
	);
	images.push(...evidenceImages(manifest.evidence_manifest));
	check(
		images.length <= MAX_FILES &&
			new Set(images.map(({ path }) => path)).size === images.length &&
			images.reduce((total, file) => total + file.bytes, 0) <= MAX_TOTAL_BYTES,
		"Snapshot exceeds its size or file limits",
	);
	check(
		snapshotDigest(manifest) === manifest.snapshot_sha256 && snapshotId(manifest) === id,
		"Snapshot digest or content-addressed ID mismatch",
	);
	if (directory) {
		for (const image of images) {
			const data = readFile(join(directory, image.path), image.bytes);
			check(data.length === image.bytes && sha256Hex(data) === image.sha256, "Frozen snapshot bytes changed");
		}
	}
	return { canonical, included };
}

export function loadSnapshot(base: string, id: string): Row {
	validateBase(base, id);
	const directory = join(base, ".physgo-review-snapshots", id);
	const manifest = readObject(join(directory, "manifest.json"), MAX_MANIFEST_BYTES);
	manifestImages(manifest, id, directory);
	const status = readObject(join(directory, "status.json"), 8 * 1024);
	check(
		own(status, ["status"]) &&
			typeof status.status === "string" &&
			["active", "superseded", "consumed"].includes(status.status),
		"Invalid snapshot lifecycle",
	);
	return { ...manifest, status: status.status, snapshot_dir: directory };
}

export function validateCoverage(base: string, phase: string, plan: string, id: string, options: Options = {}): Row {
	try {
		validateBase(base, id);
		let manifest: Row;
		if (options.previewSnapshot) {
			const { status = "active", snapshot_dir: _directory, ...data } = options.previewSnapshot;
			manifestImages(data, id);
			manifest = { ...data, status };
		} else manifest = loadSnapshot(base, id);
		check(manifest.status === "active", "Snapshot is no longer active", stale);
		const phaseId = normalizePhaseNumber(phase);
		const planKey = normalizePlanKey(plan);
		check(
			phaseId && planKey && manifest.phase === phaseId && manifest.plan === planKey,
			"Snapshot phase or plan mismatch",
			stale,
		);

		const scope = reviewScope(base, phaseId, planKey, options);
		check(
			same(scope.snapshotScope, manifest.canonical_members),
			"Canonical review scope changed since snapshot",
			stale,
		);
		check(scope.sectionHash === manifest.plan_section_hash, "PLAN section changed since snapshot", stale);
		const phaseDir = phaseDirectories(base).find((item) => item.phaseId === phaseId);
		check(phaseDir, "Snapshot phase is unavailable", stale);
		const status = options.status ?? objectFile(join(base, "phases", phaseDir.dirName), ".physgo-status.json");
		const plans = status?.plans;
		const item = isPlainObject(plans) ? plans[planKey] : undefined;
		const assessment = isPlainObject(item) ? item.assessment : undefined;
		check(
			assessmentProjectionHash(assessment) === manifest.assessment_projection_hash,
			"Assessment projection changed since snapshot",
			stale,
		);
		check(
			scope.inputsHash === manifest.content_review_inputs_hash,
			"Content review inputs changed since snapshot",
			stale,
		);
		if (options.payload) {
			check(
				same(closeTextHashes(options.payload), manifest.close_text_sha256),
				"Close text does not match the frozen snapshot",
				"review_payload_mismatch",
			);
		}
		const included = itemList(manifest.included_members);
		const records = manifest.files as Row[];
		let bytes = 0;
		for (const rel of included) {
			const image = fileImage(rel, records.find((row) => row.relpath === rel)!);
			bytes += image.bytes;
			check(bytes <= MAX_TOTAL_BYTES, "Snapshot includes exceed read limit", stale);
			const file = readFile(join(dirname(base), rel), image.bytes, stale);
			check(file.length === image.bytes && sha256Hex(file) === image.sha256, "An included member changed", stale);
		}
		return {
			ok: true,
			snapshot_id: id,
			snapshot_sha256: manifest.snapshot_sha256,
			canonical_members: manifest.canonical_members,
			included_members: included,
			assessment_projection_hash: manifest.assessment_projection_hash,
			content_review_inputs_hash: manifest.content_review_inputs_hash,
			close_text_sha256: manifest.close_text_sha256,
			coverage_policy_version: manifest.coverage_policy_version,
			status: manifest.status,
		};
	} catch (error) {
		return {
			ok: false,
			error_code: error instanceof CoverageError ? error.code : stale,
			error:
				error instanceof CoverageError ? error.message : "Review snapshot or current inputs could not be verified",
			snapshot_id: typeof id === "string" && ID.test(id) ? id : null,
		};
	}
}
