// Existing-project closure. Compute every target before asking the user.
// A review snapshot binds the *pre*-promotion inputs; after promotion only the
// approved four documents may differ, and every other evidence byte stays bound.
import { randomInt } from "node:crypto";
import { dirname, join } from "node:path";
import { readFileSync } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { inputDigest, isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { projectPhaseAcceptance } from "./repository-alignment.ts";
import { projectPlanClose } from "./repository-close.ts";
import type { ContentEdit } from "./repository-content.ts";
import { type ContentChange, expectSave, SavePlanError } from "./repository-content-plan.ts";
import { loadSnapshot } from "./repository-coverage.ts";
import { previewDirtyClear } from "./repository-dirty.ts";
import { document, optionalDocument, phaseDirectories, phaseDocuments, type Row, record } from "./repository-plan.ts";
import { projectPromotion } from "./repository-promotion.ts";
import { readSnapshotInputs } from "./repository-scope.ts";
import { normalizePhaseNumber } from "./repository-views.ts";

type Docs = ReturnType<typeof phaseDocuments>;
type RootCheck = (dir: string) => boolean;
export type ClosureJournal = {
	phase: string;
	plan: string;
	stamp: string;
	dir: string;
	files: Map<string, string | null>;
};
function checkedStatus(text: string, phase: string) {
	const data: unknown = JSON.parse(text);
	expectSave(isPlainObject(data) && validateNoForbiddenKeys(data).ok, "Invalid acceptance input.");
	const rev = record(data.session).revision;
	expectSave(typeof rev === "number" && Number.isSafeInteger(rev));
	previewDirtyClear(text, phase, rev);
	expectSave(
		text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (v) => (v.startsWith('"') ? v : "")) === JSON.stringify(data),
		"Ambiguous or lossy phase status.",
	);
	return data;
}
function acceptedStatus(
	base: string,
	phase: string,
	status: Row,
	accepted: boolean,
	time: string,
	overlay: ReadonlyMap<string, string>,
) {
	try {
		const next = projectPhaseAcceptance(base, phase, structuredClone(status), accepted, time, overlay);
		const before = record(status.session);
		expectSave(
			record(next.phase_acceptance).accepted_by_user === accepted &&
				typeof before.revision === "number" &&
				record(next.session).revision === before.revision + 1 &&
				record(next.session).dirty === before.dirty &&
				JSON.stringify(next.plans) === JSON.stringify(status.plans),
			"Unexpected phase transition.",
		);
		return next;
	} catch (e) {
		const code = e instanceof Error && "code" in e ? String(e.code) : "";
		throw new SavePlanError(
			["plans_unaccepted", "content_not_closed", "phase_sets_mismatch"].includes(code) ? code : "PHASE_NOT_READY",
			"Phase decision requires a valid current status and, for approval, verified closure of every declared plan.",
		);
	}
}
function lifecycle(accepted: boolean, phase: string) {
	return accepted
		? `Accept phase ${phase} as complete. All declared plans must be accepted and verified.`
		: `Withdraw acceptance of phase ${phase}. Individual plan decisions remain unchanged.`;
}
export function previewPhaseDecision(base: string, input: Row, time: string, allowRoot: RootCheck) {
	const { phase: raw, accepted, approvalQuote } = input;
	expectSave(
		Object.keys(input).every((k) => ["op", "phase", "accepted", "approvalQuote"].includes(k)) &&
			typeof raw === "string" &&
			typeof accepted === "boolean" &&
			typeof approvalQuote === "string" &&
			approvalQuote.trim() &&
			approvalQuote.length <= 2000 &&
			!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(approvalQuote),
		"phase_acceptance requires phase, accepted and a single-line approvalQuote.",
	);
	const phase = normalizePhaseNumber(raw);
	const folder = phaseDirectories(base).find((d) => d.phaseId === phase);
	expectSave(phase && folder, "Unknown phase.");
	const docs = phaseDocuments(base, folder);
	expectSave(
		allowRoot(docs.dir) && docs.meta?.schema_version === 1 && !docs.meta.archived && !docs.meta.archive_ref,
		"Phase is unavailable or archived.",
	);
	const dir = join("phases", folder.dirName);
	const file = join(dir, ".physgo-status.json");
	const before = document(base, file, true);
	const status = checkedStatus(before, phase);
	const sources = [
		"state.json",
		"CONTEXT.md",
		join(dir, ".physgo-phase.json"),
		join(dir, `${phase}-CONTEXT.md`),
		join(dir, `${phase}-SUMMARY.md`),
		join(dir, `${phase}-PLAN.md`),
		join(dir, "PLAN.md"),
	];
	const capture = () => sources.map((name) => [name, optionalDocument(base, name)]);
	const inputs = capture();
	const after = `${JSON.stringify(acceptedStatus(base, phase, status, accepted, time, new Map()), null, 2)}\n`;
	checkedStatus(after, phase);
	const digest = inputDigest({ input, inputs, before, after });
	const stateHash = sha256Hex(document(base, "state.json", true));
	const revision = record(record(JSON.parse(after)).session).revision;
	const lines = [
		lifecycle(accepted, phase),
		"Proposed reason or quote (unverified)",
		JSON.stringify(approvalQuote),
		`Plans: ${[...docs.plans.keys()].join(", ")}`,
		`PhysGo/${file}`,
		`Revision ${revision}`,
		"This confirmation records your decision. The supplied quote alone cannot authorize it.",
	];
	const recheck = (n: number) =>
		allowRoot(docs.dir) &&
		phaseDirectories(base).find((d) => d.phaseId === phase)?.dirName === folder.dirName &&
		document(base, file, true) === (n ? after : before) &&
		inputDigest(capture()) === inputDigest(inputs) &&
		`${JSON.stringify(acceptedStatus(base, phase, status, accepted, time, new Map()), null, 2)}\n` === after;
	return {
		edits: [{ file, before, after }],
		stateHash,
		digest,
		lines,
		recheck,
		reviewSummary: [
			accepted ? `验收整个阶段 ${phase}，将该阶段标为完成。` : `撤销阶段 ${phase} 的验收，保留各计划的决定。`,
			"涉及计划 · " + [...docs.plans.keys()].join(", "),
			"取消不会撤销之前的保存或验收。",
		],
		title: accepted ? `Accept entire phase ${phase}?` : `Withdraw phase ${phase} acceptance?`,
		result: {
			ok: true,
			written: true,
			accepted,
			accepted_at: record(record(JSON.parse(after)).phase_acceptance).accepted_at,
			phase,
			revision,
			acceptanceChanged: record(status.phase_acceptance).accepted_by_user !== accepted,
		},
	};
}

export function projectFinalization(
	base: string,
	p: ContentChange["normalized"],
	docs: Docs,
	prior: string,
	timestamp: string,
	preceding: ContentEdit[],
	allowRoot: RootCheck,
) {
	const phase = p.phase,
		dir = join("phases", docs.raw.phase_dir);
	const statusFile = join(dir, ".physgo-status.json");
	const summaryFile = join(dir, `${phase}-SUMMARY.md`);
	const phaseContextFile = join(dir, `${phase}-CONTEXT.md`);
	const originals = new Map<string, string | null>();
	const overlay = new Map(preceding.map((e) => [e.file, e.after]));
	const lines: string[] = [];
	const edits: ContentEdit[] = [];
	const consumed: ContentEdit[] = [];
	const checks: ((count: number) => boolean)[] = [];
	let journal: ClosureJournal | undefined;
	let data = checkedStatus(prior, phase);
	const start = record(data.session);
	expectSave(
		typeof start.revision === "number" && docs.valid && docs.file && allowRoot(docs.dir),
		"Invalid phase input.",
	);
	const remember = (file: string) => {
		const text = optionalDocument(base, file);
		originals.set(file, text);
		return overlay.get(file) ?? text;
	};
	const context = remember("CONTEXT.md");
	const summary = remember(summaryFile);
	const phaseContext = remember(phaseContextFile);
	expectSave(context !== null);
	const add = (file: string, before: string | null, after: string) => {
		expectSave(Buffer.byteLength(after) <= 4 * 1024 * 1024, "Oversized closure file.");
		if (before !== after) edits.push({ file, before, after });
		overlay.set(file, after);
	};
	const closedPlans: string[] = [];
	for (const item of p.close ?? []) {
		const plan = item.plan;
		const info = docs.plans.get(plan);
		expectSave(info?.content, "Undeclared plan.");
		const stamp = timestamp.slice(0, 19).replace(/[-:]/g, "") + String(randomInt(1000000)).padStart(6, "0");
		const current = data;
		const beforePromotion = new Map(overlay);
		const project = () =>
			projectPlanClose(base, structuredClone(current), item, {
				timestamp,
				stamp,
				allowRoot,
				overlay: beforePromotion,
			});
		const projected = project();
		if (projected.alreadyClosed) {
			lines.push(`Already closed · ${plan}`);
			continue;
		}
		// A real promotion changes the shared project context. Two snapshots of the
		// original context cannot both authorize successive promotions in one save.
		expectSave(
			!journal,
			"Review the next plan against the promoted context before closing it.",
			"review_snapshot_stale",
		);
		const id = projected.snapshotId;
		const manifest = loadSnapshot(base, id);
		expectSave(
			manifest.status === "active" &&
				manifest.plan === plan &&
				manifest.phase === phase &&
				Array.isArray(manifest.included_members) &&
				Array.isArray(manifest.files),
			"Unverified review snapshot.",
		);
		const capture = readSnapshotInputs(base, phase, plan, manifest.included_members as string[], allowRoot);
		const protectedInputs = new Map(Array.from(capture.members, ([key, value]) => [key, value.sha256]));
		for (const [name, expected] of [
			["CONTEXT.md", context],
			[summaryFile, summary],
			[phaseContextFile, phaseContext],
		] as const) {
			const input = manifest.files.find((f) => record(f).relpath === `PhysGo/${name}`);
			expectSave(
				expected === null ? !input : input && record(input).sha256 === sha256Hex(expected),
				"Summary or context was not covered by the current snapshot.",
			);
			protectedInputs.delete(`PhysGo/${name}`);
		}
		for (const [path, value] of overlay)
			expectSave(
				!protectedInputs.has(`PhysGo/${path}`) || protectedInputs.get(`PhysGo/${path}`) === sha256Hex(value),
				"Save would invalidate reviewed inputs.",
			);
		for (const path of item.evidencePaths ?? []) {
			if (!/^(?:obs|observation):/u.test(path))
				expectSave(protectedInputs.has(path.split("#")[0]), "Additional evidence must be in the frozen review.");
		}
		const statusPath = join(".physgo-review-snapshots", id, "status.json");
		const active = remember(statusPath);
		expectSave(active !== null && record(JSON.parse(active)).status === "active");
		const previous = data;
		data = projected.status;
		expectSave(
			record(record(record(data.plans)[plan]).acceptance).accepted_by_user === true &&
				record(data.session).revision === start.revision + 2 &&
				record(data.session).dirty === start.dirty &&
				JSON.stringify(previous.phase_acceptance) === JSON.stringify(data.phase_acceptance),
			"Unexpected plan transition.",
		);
		const rendered = projectPromotion({
			phase,
			plan,
			phaseDir: join("PhysGo", dir),
			phaseName: docs.raw.phase_dir.slice(phase.length + 1),
			planName: info.title ?? "",
			summaryTitle: item.summaryTitle,
			summaryMd: item.summaryMd,
			entry: item.entry ?? "",
			sectionHash: projected.sectionHash,
			date: timestamp.slice(0, 10),
			summary,
			context,
			phaseContext,
			declaredPlans: [...docs.plans.keys()],
		});
		add(summaryFile, summary, rendered.summary);
		add(phaseContextFile, phaseContext, rendered.phaseContext);
		add("CONTEXT.md", context, rendered.context);
		consumed.push({ file: statusPath, before: active, after: '{"status":"consumed"}\n' });
		journal = {
			phase,
			plan,
			stamp,
			dir,
			files: new Map([
				[summaryFile, summary],
				[phaseContextFile, phaseContext],
				["CONTEXT.md", context],
				[statusFile, prior],
			]),
		};
		const reviewed = inputDigest(projected);
		checks.push((count) => {
			if (!count && inputDigest(project()) !== reviewed) return false;
			const frozen = loadSnapshot(base, id);
			if (frozen.snapshot_sha256 !== manifest.snapshot_sha256) return false;
			for (const [path, digest] of protectedInputs) {
				const file = join(dirname(base), path);
				if (!allowRoot(dirname(file)) || sha256Hex(readFileSync(file)) !== digest) return false;
			}
			return true;
		});
		closedPlans.push(plan);
		lines.push(
			`Accept and close plan ${plan} · ${id}`,
			"Write SUMMARY, promote CONTEXT, record user acceptance and consume the review snapshot.",
		);
	}
	const beforeDecision = data;
	if (p.phaseAcceptance !== undefined) {
		const accepted = p.phaseAcceptance;
		data = acceptedStatus(base, phase, beforeDecision, accepted, timestamp, overlay);
		const binding = inputDigest(data);
		checks.push(
			() => inputDigest(acceptedStatus(base, phase, beforeDecision, accepted, timestamp, overlay)) === binding,
		);
		lines.push(lifecycle(accepted, phase));
	}
	const revision = record(data.session).revision;
	expectSave(typeof revision === "number");
	const after = `${JSON.stringify(data, null, 2)}\n`;
	checkedStatus(after, phase);
	if (closedPlans.length || p.phaseAcceptance !== undefined) add(statusFile, prior, after);
	edits.push(...consumed);
	const recheck = (n: number) => {
		if (!allowRoot(docs.dir) || !checks.every((check) => check(n))) return false;
		for (const [name, before] of originals) {
			const value = edits.slice(0, n).findLast((e) => e.file === name)?.after ?? before;
			if (name !== "CONTEXT.md" && optionalDocument(base, name) !== value) return false;
		}
		return true;
	};
	return {
		edits,
		lines,
		revision,
		closedPlans,
		journal,
		recheck,
		after: closedPlans.length || p.phaseAcceptance !== undefined ? after : prior,
	};
}
