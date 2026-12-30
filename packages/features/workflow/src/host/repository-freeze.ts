// Freeze only reviewed inputs. Publish a complete, private directory in a single
// rename under the existing repository lock. The shared journal tracks its manifest
// and every lifecycle change; no new writer or independent approval is introduced.
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "../engine/files.ts";
import { ensurePrivateDir, sha256Hex, writeFileAtomic } from "../engine/storage/index.ts";
import { inputDigest, validateNoForbiddenKeys } from "./contract.ts";
import { expectSave } from "./repository-content-plan.ts";
import { loadSnapshot, validateCoverage } from "./repository-coverage.ts";
import { document, objectFile, phaseDirectories, phaseDocuments, type Row, record } from "./repository-plan.ts";
import { buildSnapshot, closeTextHashes } from "./repository-snapshot.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

const archive = ".physgo-review-snapshots";
const idPattern = /^rs-[0-9a-f]{16}$/;
type Edit = { file: string; before: string | null; after: string };
function line(value: unknown, max: number, empty = false) {
	expectSave(
		typeof value === "string" &&
			(empty || value.trim()) &&
			value.trim().length <= max &&
			!/[\p{C}\p{Zl}\p{Zp}]/u.test(value.trim()),
		"Invalid snapshot field.",
	);
	return value.trim();
}
function changesToPrior(base: string, phase: string, plan: string, id: string) {
	const root = join(base, archive);
	const edits: Edit[] = [];
	if (!existsSync(root)) return edits;
	const old = readdirSync(root)
		.filter((name) => idPattern.test(name) && name !== id)
		.sort();
	expectSave(old.length <= 2048, "Snapshot inventory too large.");
	for (const name of old) {
		const dir = join(root, name);
		const meta = objectFile(dir, "manifest.json");
		if (meta?.phase !== phase || meta.plan !== plan) continue;
		const file = join(archive, name, "status.json");
		const before = document(base, file, true);
		const state = record(JSON.parse(before)).status;
		if (state === "superseded") continue;
		expectSave(state === "active" || state === "consumed", "Unknown snapshot status.");
		const prior = loadSnapshot(base, name);
		expectSave(
			prior.snapshot_id === name && prior.phase === phase && prior.plan === plan && prior.status === state,
			"Invalid prior snapshot.",
		);
		edits.push({ file, before, after: '{"status":"superseded"}\n' });
	}
	return edits;
}

function publish(destination: string, files: Map<string, Buffer>, ready: () => boolean) {
	const root = dirname(destination);
	ensurePrivateDir(root);
	const staging = join(root, `.stage-${randomUUID()}`);
	mkdirSync(staging, { mode: 0o700 });
	let staged = true;
	try {
		for (const [file, bytes] of files) {
			expectSave(
				!file.includes("\\") && file.split("/").every((x) => x && x !== ".." && x !== "."),
				"Unsafe snapshot member.",
			);
			const path = join(staging, file);
			ensurePrivateDir(dirname(path));
			writeFileAtomic(path, bytes, { createOnly: true });
			if (!readFileSync(path).equals(bytes)) throw new Error("Snapshot staging verification failed");
		}
		if (!ready() || existsSync(destination)) throw new Error("Snapshot changed before publication");
		renameSync(staging, destination);
		staged = false;
	} finally {
		if (staged) rmSync(staging, { recursive: true, force: true });
	}
}
export function readFrozenReview(base: string, raw: unknown) {
	if (typeof raw !== "string" || !idPattern.test(raw)) throw new Error("Expected snapshotId rs-<16 hex>.");
	const snap = loadSnapshot(base, raw);
	if (typeof snap.phase !== "string" || typeof snap.plan !== "string") throw new Error("Invalid review snapshot.");
	const coverage = validateCoverage(base, snap.phase, snap.plan, raw, { previewSnapshot: snap });
	const snapshot: Row = { ...snap, snapshot_dir: join("PhysGo", archive, raw) };
	const original = objectFile(base, join(archive, raw, "frozen/close.json"));
	let close = null;
	if (original && coverage.ok) {
		const { summary_title, summary_md, entry } = original;
		expectSave(
			typeof summary_title === "string" &&
				typeof summary_md === "string" &&
				typeof entry === "string" &&
				inputDigest(closeTextHashes({ summary_title, summary_md, entry })) === inputDigest(snap.close_text_sha256),
			"Reviewed summary differs from the frozen snapshot.",
		);
		close = {
			phase: snap.phase,
			plan: snap.plan,
			snapshotId: raw,
			summaryTitle: summary_title,
			summaryMd: summary_md,
			entry,
		};
	}
	return { ok: true, snapshot, coverage, close };
}

export function previewFreeze(base: string, input: Row, time: string, allowRoot: (dir: string) => boolean) {
	expectSave(
		validateNoForbiddenKeys(input).ok &&
			Object.keys(input).every((k) =>
				["op", "phase", "plan", "summaryTitle", "summaryMd", "entry", "include"].includes(k),
			),
		"Invalid content_review_snapshot fields.",
	);
	const phase = normalizePhaseNumber(line(input.phase, 32));
	const plan = normalizePlanKey(line(input.plan, 64));
	expectSave(phase && plan && plan.startsWith(`${phase}-`), "Mismatched snapshot target.");
	const folder = phaseDirectories(base).find((p) => p.phaseId === phase);
	expectSave(folder, "Unknown snapshot phase.");
	const docs = phaseDocuments(base, folder);
	expectSave(
		docs.valid &&
			docs.file &&
			docs.plans.get(plan)?.content &&
			docs.meta?.schema_version === 1 &&
			!docs.meta.archived &&
			!docs.meta.archive_ref &&
			!docs.status?.archived &&
			!docs.status?.archive &&
			!docs.status?.archive_ref &&
			allowRoot(docs.dir),
		"Unknown or archived plan.",
	);
	const summary = input.summaryMd;
	expectSave(
		typeof summary === "string" &&
			summary.trim() &&
			summary.length <= 8000 &&
			!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(summary.replace(/\r?\n|\t/g, "")),
		"Invalid snapshot summary.",
	);
	const payload = {
		summary_title: line(input.summaryTitle, 300),
		summary_md: summary,
		entry: line(input.entry === undefined ? "" : input.entry, 1000, true),
	};
	const extra = input.include === undefined ? [] : input.include;
	expectSave(Array.isArray(extra) && extra.length <= 100, "Invalid snapshot includes.");
	const include = extra.map((p: unknown) => line(p, 1024));
	expectSave(JSON.stringify({ ...payload, include }).length <= 65536, "Snapshot request too large.");
	const project = () => buildSnapshot(base, phase, plan, payload, include, time, allowRoot);
	const { manifest, files } = project();
	const id = manifest.snapshot_id;
	expectSave(typeof id === "string" && idPattern.test(id), "Invalid snapshot identifier.");
	const dest = join(base, archive, id);
	const reused = existsSync(dest);
	const stateHash = sha256Hex(document(base, "state.json", true));
	// Lifecycle metadata is deliberately excluded from a deterministic snapshot ID.
	// It must still be unchanged while an approval is outstanding.
	const phaseBinding = () =>
		inputDigest([document(docs.dir, ".physgo-phase.json", true), document(docs.dir, ".physgo-status.json")]);
	const binding = phaseBinding();
	const dir = join("PhysGo", archive, id);
	const manifestFile = join(archive, id, "manifest.json");
	const edits: Edit[] = [];
	let snapshot: Row = { ...manifest, status: "active" };
	if (reused) {
		const previous = readFrozenReview(base, id);
		expectSave(previous.coverage.ok === true, "Stale or damaged snapshot.");
		snapshot = previous.snapshot;
	} else {
		expectSave(
			validateCoverage(base, phase, plan, id, { previewSnapshot: snapshot, payload }).ok === true,
			"Invalid frozen scope or close payload.",
		);
		const bytes = files.get("manifest.json");
		expectSave(
			bytes && bytes.length <= 4 * 1024 * 1024 && files.has("status.json"),
			"Missing or oversized snapshot metadata.",
		);
		edits.push(
			{ file: manifestFile, before: null, after: bytes.toString("utf8") },
			...changesToPrior(base, phase, plan, id),
		);
	}
	const result = { ...snapshot, snapshot_dir: dir, ok: true, created: !reused, reused, snapshot_id: id };
	const digest = inputDigest({ op: input.op, stateHash, binding, manifest, edits, reused });
	const lines = [
		`Freeze review evidence · ${phase} / ${plan}`,
		dir,
		payload.summary_title,
		payload.summary_md,
		payload.entry,
		"Files and evidence (SHA-256)",
		...Array.from(files, ([name, bytes]) => `${name} · ${bytes.length} B · ${sha256Hex(bytes)}`),
		...edits.slice(1).map((edit) => `Supersede ${edit.file}`),
		"Snapshot only. No new user acceptance or phase closure.",
	];
	expectSave(Buffer.byteLength(lines.join("\n")) <= 60000, "Snapshot preview too large.");
	const recheck = (n: number) => {
		if (!allowRoot(docs.dir) || sha256Hex(document(base, "state.json", true)) !== stateHash) return false;
		if (n === 0 && !reused && phaseBinding() !== binding) return false;
		if (n === 0 && !reused)
			return (
				!existsSync(dest) &&
				inputDigest(changesToPrior(base, phase, plan, id)) === inputDigest(edits.slice(1)) &&
				project().manifest.snapshot_sha256 === manifest.snapshot_sha256
			);
		const check = readFrozenReview(base, id);
		if (
			check.coverage.ok !== true ||
			check.snapshot.snapshot_sha256 !== snapshot.snapshot_sha256 ||
			check.snapshot.status !== snapshot.status
		)
			return false;
		return edits.every((edit, index) => document(base, edit.file, true) === (index < n ? edit.after : edit.before));
	};
	return {
		title: "Freeze content review snapshot",
		digest,
		edits,
		stateHash,
		lines,
		result,
		recheck,
		snapshot,
		publishSnapshot(file: string, ready: () => boolean) {
			if (reused || file !== manifestFile) return false;
			publish(dest, files, ready);
			return true;
		},
	};
}
