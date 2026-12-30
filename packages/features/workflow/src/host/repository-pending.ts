import { join } from "node:path";
import { existsSync, unlinkSync } from "../engine/files.ts";
import { sha256Hex, writeFileAtomic } from "../engine/storage/index.ts";
import {
	document,
	documentHash,
	objectFile,
	optionalDocument,
	phaseDirectories,
	type Row,
	record,
} from "./repository-plan.ts";

function transaction(base: string) {
	const archive = existsSync(join(base, ".plan-backups/pending.json")) ? ".plan-backups" : ".save-backups";
	return { archive, marker: archive + "/pending.json" };
}
const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
function check(value: unknown): asserts value {
	if (!value) throw Error("Unverified interruption. Inspect PhysGo/.save-backups/pending.json.");
}

// Allow a restarted session to offer recovery, without making ordinary writes eligible.
export function pendingOwner(base: string) {
	const { archive, marker } = transaction(base);
	const journal = optionalDocument(base, marker);
	if (!journal) return;
	const data = record(JSON.parse(journal));
	if (
		archive === ".plan-backups"
			? data.kind === "plan_patch"
			: data.kind === "save_content_operation_receipt" || data.op === "archive"
	)
		return { archive, journal };
}

function memoryPaths(data: Row, entries: Row[]) {
	const index = entries[0].file;
	if (entries.length === 3) return ["STATE.md", "CONTEXT.md", "state.json"]; // restore
	const m =
		typeof index === "string" &&
		/^archived\/records\/(\d{4}-\d\d-\d\d-00-memory-([a-f0-9]{16}))\/files\/PhysGo\/00-memory-\2\.json$/.exec(index);
	check(m);
	const dir = "archived/records/" + m[1] + "/";
	const expected = [
		...["00-memory-" + m[2] + ".json", "state-before.json", "STATE-before.md", "CONTEXT-before.md"].map(
			(f) => dir + "files/PhysGo/" + f,
		),
		dir + "MANIFEST.json",
		"archived/ARCHIVE-LOG.jsonl",
		"archived/.physgo-archive-head.json",
		"STATE.md",
		"CONTEXT.md",
		"state.json",
	];
	check(data.op === "archive" && expected.length === entries.length);
	return expected;
}

function scan(base: string, phaseDir?: string) {
	const { archive, marker } = transaction(base);
	const data = objectFile(base, marker);
	check(data && Array.isArray(data.entries) && data.entries.length > 0 && data.entries.length <= 16);
	const entries = data.entries.map(record);
	const memory = data.op === "archive";
	const patch = archive === ".plan-backups";
	if (patch) {
		check(
			data.kind === "plan_patch" &&
				data.op === "plan" &&
				hash(data.opId) &&
				typeof data.phase === "string" &&
				entries.length === 2,
		);
		phaseDir = phaseDirectories(base, data.phase).find((p) => p.phaseId === data.phase)?.dirName;
		check(phaseDir);
	} else if (!memory) {
		check(
			data.kind === "save_content_operation_receipt" &&
				typeof data.contentHash === "string" &&
				hash(data.contentHash) &&
				data.opId === "sc-" + data.contentHash.slice(0, 32),
		);
		if (!phaseDir && typeof data.phase === "string")
			phaseDir = phaseDirectories(base, data.phase).find((p) => p.phaseId === data.phase)?.dirName;
		check(phaseDir && (data.phase === undefined || data.phase === phaseDir.split("-")[0]));
	}
	const opId = memory
		? String(data.opId ?? entries.find((e) => e.backup)?.backup).replace(/-\d+\.bak$/, "")
		: String(data.opId);
	if (memory) check(hash(opId));
	const path = join(archive, opId + ".json");
	const receipt = objectFile(base, path);

	if (receipt)
		check(
			receipt.op === data.op &&
				receipt.opId === data.opId &&
				receipt.phase === data.phase &&
				receipt.previewDigest === data.previewDigest &&
				receipt.contentHash === data.contentHash &&
				JSON.stringify(receipt.entries) === JSON.stringify(entries),
		);
	const phase = phaseDir?.split("-")[0];
	const statusFile = join("phases", phaseDir ?? "", ".physgo-status.json");
	const permitted = new Set([
		"state.json",
		"STATE.md",
		"CONTEXT.md",
		"DEFICIENCIES.md",
		statusFile,
		join("phases", phaseDir ?? "", phase + "-SUMMARY.md"),
		join("phases", phaseDir ?? "", phase + "-CONTEXT.md"),
	]);
	const paths = memory ? memoryPaths(data, entries) : undefined;
	const seen = new Set<string>();
	const issues: string[] = [];
	const targets = entries.map(({ file, before, after, intermediate, backup }, i) => {
		check(
			typeof file === "string" &&
				!seen.has(file) &&
				hash(after) &&
				(before === null || hash(before)) &&
				(intermediate === undefined || hash(intermediate)),
		);
		seen.add(file);
		if (patch) {
			check(
				i === 0
					? file === statusFile
					: before !== null &&
							[phase + "-PLAN.md", "PLAN.md"].some((name) => file === join("phases", phaseDir!, name)),
			);
		} else if (paths)
			check(
				paths[i] === file &&
					(i < 5 && entries.length > 3 ? before === null : before !== null || file.startsWith("archived/")),
			);
		else
			check(
				(permitted.has(file) || /^\.physgo-review-snapshots\/rs-[a-f0-9]{16}\/status\.json$/.test(file)) &&
					(before !== null || file === "DEFICIENCIES.md" || (file.startsWith("phases/") && file.endsWith(".md"))),
			);
		const observed = documentHash(base, file);
		const kind =
			observed === after
				? "after"
				: observed === before
					? "before"
					: observed === intermediate
						? "intermediate"
						: "conflict";
		if (kind === "conflict") issues.push(file);
		let original: string | null = null;
		if (before !== null) {
			check(
				typeof backup === "string" &&
					(backup === opId + "-" + i + ".bak" ||
						(typeof data.backupId === "string" &&
							hash(data.backupId) &&
							backup === data.backupId + "-" + i + ".bak")),
			);

			original = optionalDocument(base, join(archive, backup));
			if (original === null ? receipt || observed !== before : sha256Hex(original) !== before)
				issues.push(join(archive, backup));
		}
		return { file, observed, before, original, kind };
	});
	const observed = targets.map((t) => t.kind);
	const untouched = targets.every((t) => t.observed === t.before);
	check(receipt || untouched);
	const { dirty, revision } = memory ? {} : record(objectFile(base, statusFile)?.session);
	const changed = seen.has(statusFile);
	const matches =
		observed.every((k) => k === "after") &&
		(memory ||
			patch ||
			(typeof data.expectedRevision === "number" &&
				revision === (data.finalRevision ?? data.expectedRevision + (changed ? 1 : 0)) &&
				dirty === (data.finalDirty ?? !(data.clearDirty ?? changed))));
	const result = record(receipt?.result);
	const t6 = record(result.t6);
	const committed =
		matches &&
		receipt?.status === "committed" &&
		receipt.verified === entries.length &&
		(patch
			? result.scope === "plan" && result.planId === data.planId && result.revision === revision
			: memory
				? typeof result.packageId === "string"
				: data.phase === phase &&
					t6.complete === true &&
					record(t6.readback).ok === true &&
					result.opId === opId &&
					result.contentHash === data.contentHash &&
					result.revision === revision);
	const verified =
		typeof data.previewDigest === "string" &&
		/^sha256:[a-f0-9]{64}$/.test(data.previewDigest) &&
		(patch || memory || (data.op === "save_content" && data.phase === phase));
	const action =
		issues.length || !verified
			? "review"
			: committed
				? "finish"
				: receipt && receipt.status !== "pending" && !(memory && !receipt.status)
					? "review"
					: "restore";
	const info = {
		status: "unknown",
		requiresReview: true,
		opId,
		observed,
		files: targets.map((t) => t.file),
		issues,
		action,
		reason: committed
			? "committed_receipt_with_pending_marker"
			: matches
				? "writes_match_but_unverified"
				: untouched
					? "no_changes_observed"
					: "partial_or_conflicting_changes",
	};
	const digest = sha256Hex(
		JSON.stringify([documentHash(base, marker), documentHash(base, path), info, revision, dirty]),
	);
	return { info, digest, path, targets, data, archive, marker };
}

export function inspectPendingSave(base: string, phaseDir?: string) {
	try {
		if (!existsSync(join(base, transaction(base).marker))) return;
		return scan(base, phaseDir).info;
	} catch {
		return {
			status: "unknown",
			reason: "unverified_receipt",
			requiresReview: true,
			action: "review",
			marker: "PhysGo/" + transaction(base).marker,
		};
	}
}

export function previewRecovery(base: string) {
	const { info, digest, path, targets, data, archive, marker } = scan(base);
	check(info.action !== "review");
	const restore = info.action === "restore";
	const edits = restore ? targets.filter((t) => t.observed !== t.before).reverse() : [];
	const summary = restore
		? "未核实提交，将恢复保存前的内容，移除本次新建的文件，保留备份。"
		: "已核实提交，只清除中断标记，保留已保存内容。";
	const lines = [summary, info.opId, ...targets.map((t) => t.kind + " · PhysGo/" + t.file)];
	const recheck = () => scan(base).digest === digest;
	function settle(held: () => boolean) {
		check(held() && recheck());
		const receipt = documentHash(base, path);
		const intact = () => held() && documentHash(base, path) === receipt;
		if (restore) {
			for (const { file, observed, original, before } of edits) {
				check(intact() && documentHash(base, file) === observed);
				if (original === null) unlinkSync(join(base, file));
				else writeFileAtomic(join(base, file), original);
				check(documentHash(base, file) === before);
			}
			check(intact() && targets.every((t) => documentHash(base, t.file) === t.before));
			if (receipt !== null) {
				const history = join(base, archive, info.opId + "-" + digest + ".rolled-back.json");
				const audit = JSON.stringify({ ...data, status: "rolled_back" });
				if (!existsSync(history)) writeFileAtomic(history, audit, { createOnly: true });
				check(document(history, "", true) === audit && intact());
				unlinkSync(join(base, path));
			}
		}
		check(held() && (restore ? targets.every((t) => documentHash(base, t.file) === t.before) : recheck()));
		unlinkSync(join(base, marker));
		return { opId: info.opId, status: restore ? "rolled_back" : "committed", restored: edits.map((t) => t.file) };
	}
	return { title: "Save Work · Recovery", lines, reviewSummary: lines, digest, recheck, settle };
}
