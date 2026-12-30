import { dirname, join } from "node:path";
import { existsSync, readdirSync } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { inputDigest, isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { normalizeAssessments, projectAssessments } from "./repository-assessment.ts";
import { expectSave } from "./repository-content-plan.ts";
import { previewDirtyClear } from "./repository-dirty.ts";
import { previewPhaseDecision } from "./repository-finalize.ts";
import { previewFreeze } from "./repository-freeze.ts";
import { document, phaseDirectories, phaseDocuments, type Row, record } from "./repository-plan.ts";
import { normalizeContentReviews, projectContentReviews } from "./repository-review.ts";
import { assertUnambiguousEvidence } from "./repository-scope.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

export const judgmentOps = ["assessment_write", "content_review_record", "content_review_snapshot", "phase_acceptance"];
type Docs = ReturnType<typeof phaseDocuments>;
type Projection = {
	phase: string;
	timestamp: string;
	docs: Docs;
	status: string;
	planText: string;
	assessments?: Row[];
	contentReviews?: Row[];
	previewSnapshot?: Row;
	overlay?: ReadonlyMap<string, string>;
	allowRoot: (dir: string) => boolean;
};
export function statusProjection(input: Projection) {
	const {
		phase,
		docs,
		timestamp,
		planText,
		status,
		assessments = [],
		contentReviews = [],
		overlay,
		allowRoot,
	} = input;
	const base = dirname(dirname(docs.dir));
	expectSave(
		docs.valid &&
			docs.file &&
			docs.meta?.schema_version === 1 &&
			!docs.meta.archived &&
			!docs.meta.archive_ref &&
			!docs.status?.archived &&
			!docs.status?.archive &&
			!docs.status?.archive_ref &&
			record(docs.status?.phase_acceptance).accepted_by_user === false,
		"Invalid, accepted or archived phase.",
	);
	const before: unknown = JSON.parse(status);
	expectSave(isPlainObject(before));
	const revision = record(before.session).revision ?? 0;
	expectSave(typeof revision === "number" && Number.isSafeInteger(revision), "Invalid phase revision.");
	previewDirtyClear(status, phase, revision);
	const compact = status.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (v) => (v.startsWith('"') ? v : ""));
	expectSave(compact === JSON.stringify(before), "Ambiguous or lossy phase status serialization.");
	const opts = {
		phase,
		timestamp,
		planText,
		phaseDir: docs.dir,
		meta: docs.meta,
		overlay,
		allowRoot,
		previewSnapshot: input.previewSnapshot,
	};
	const participants = new Set<string>();
	for (const item of [...assessments, ...contentReviews]) {
		const plan = item.plan;
		expectSave(
			item.phase === phase && typeof plan === "string" && docs.plans.get(plan)?.content,
			"Unknown target plan.",
		);
		participants.add(plan);
	}
	const project = () => {
		expectSave(allowRoot(docs.dir), "Phase outside permitted roots.");
		const archived = join(base, "archived");
		if (existsSync(archived)) {
			const names = readdirSync(archived);
			for (const key of participants)
				expectSave(!names.some((n) => n === key || n.startsWith(`${key}-`)), "An archived copy needs review.");
		}
		const next = structuredClone(before) as Row;
		assertUnambiguousEvidence(base, phase, assessments);
		if (assessments.length) projectAssessments(next, assessments, opts);
		if (contentReviews.length) projectContentReviews(next, contentReviews, opts);
		const latest = record(next.session);
		expectSave(
			latest.revision === revision + assessments.length + contentReviews.length &&
				latest.dirty === record(before.session).dirty,
			"Unexpected revision or dirty transition.",
		);
		expectSave(
			JSON.stringify(next.phase_acceptance) === JSON.stringify(record(before).phase_acceptance),
			"Phase acceptance cannot change.",
		);
		const plans = record(next.plans);
		for (const [key, entry] of Object.entries(plans)) {
			const old = record(record(record(before).plans)[key]);
			expectSave(
				record(record(entry).acceptance).accepted_by_user !== true ||
					record(old.acceptance).accepted_by_user === true,
				"Plan acceptance cannot be granted by assessment.",
			);
		}
		const after = `${JSON.stringify(next, null, 2)}\n`;
		expectSave(Buffer.byteLength(after) <= 4 * 1024 * 1024, "Phase status exceeds size limit.");
		return after;
	};
	const after = project();
	const nextRevision = revision + assessments.length + contentReviews.length;
	previewDirtyClear(after, phase, nextRevision);
	return { after, revision: nextRevision, recheck: () => project() === after };
}

function readAssessment(base: string, path: unknown, allowRoot: (dir: string) => boolean) {
	expectSave(
		typeof path === "string" &&
			path.length <= 512 &&
			/\.json$/i.test(path) &&
			!/[\\:\p{C}]/u.test(path) &&
			path
				.split("/")
				.every(
					(part) =>
						!!part &&
						part.trim() === part &&
						!part.startsWith(".") &&
						!/^(?:state|node_modules|state\.json|credentials?|secrets?)$|(?:^|[-_.])(?:password|tokens?|secret|auth|credentials?|private|keys?)(?:$|[-_.])/i.test(
							part,
						),
				),
		"Unsafe assessment source.",
	);
	const source = join(dirname(base), path);
	expectSave(allowRoot(dirname(source)), "Assessment source outside allowed directories.");
	const text = document(source, "", true);
	expectSave(Buffer.byteLength(text) <= 256 * 1024, "Assessment input exceeds 256 KiB.");
	const data: unknown = JSON.parse(text);
	expectSave(
		isPlainObject(data) &&
			validateNoForbiddenKeys(data).ok &&
			Object.keys(data).every((k) =>
				["status", "source", "evidence", "criteria", "provisional", "reviewed_by"].includes(k),
			),
		"Invalid assessment JSON.",
	);
	return { text, data };
}
export function previewJudgment(base: string, input: Row, timestamp: string, allowRoot: (dir: string) => boolean) {
	if (input.op === "phase_acceptance") return previewPhaseDecision(base, input, timestamp, allowRoot);
	if (input.op === "content_review_snapshot") return previewFreeze(base, input, timestamp, allowRoot);
	const { op, phase: rawPhase, plan: rawPlan, ...fields } = input;
	expectSave(typeof rawPhase === "string" && typeof rawPlan === "string" && validateNoForbiddenKeys(input).ok);
	const phase = normalizePhaseNumber(rawPhase);
	const plan = normalizePlanKey(rawPlan);
	expectSave(phase && plan && plan.startsWith(`${phase}-`));
	const folder = phaseDirectories(base).find((f) => f.phaseId === phase);
	expectSave(folder, "Unknown phase.");
	const docs = phaseDocuments(base, folder);
	expectSave(docs.file && docs.plans.get(plan)?.content, "Unknown plan.");
	const state = document(base, "state.json", true);
	const stateHash = sha256Hex(state);
	const file = join("phases", folder.dirName, ".physgo-status.json");
	const status = document(base, file, true);
	const planText = document(docs.dir, docs.file, true);
	const meta = document(docs.dir, ".physgo-phase.json", true);
	const reviewing = op === "content_review_record";
	expectSave(
		reviewing || (op === "assessment_write" && Object.keys(fields).length === 1 && Object.hasOwn(fields, "path")),
	);
	const source = reviewing ? undefined : readAssessment(base, fields.path, allowRoot);
	const assessments = source ? normalizeAssessments([{ phase, plan, ...source.data }], phase) : [];
	const contentReviews = reviewing ? normalizeContentReviews([{ phase, plan, ...fields }], phase) : [];
	const review = contentReviews[0];
	const freeze =
		review?.summaryMd !== undefined && !review.snapshotId
			? previewFreeze(
					base,
					{
						op: "content_review_snapshot",
						phase,
						plan,
						summaryTitle: review.summaryTitle,
						summaryMd: review.summaryMd,
						entry: review.entry ?? "",
						include: review.scope,
					},
					timestamp,
					allowRoot,
				)
			: undefined;
	if (freeze) review.snapshotId = freeze.result.snapshot_id;
	const change = statusProjection({
		previewSnapshot: freeze?.snapshot,
		phase,
		docs,
		timestamp,
		status,
		planText,
		assessments,
		contentReviews,
		allowRoot,
	});
	const { revision, after } = change;
	const payload = assessments[0] ?? contentReviews[0];
	const lines = [
		`${String(op)} · ${phase} / ${plan}`,
		`PhysGo/${file} · revision ${revision}`,
		...(source ? [String(fields.path), sha256Hex(source.text)] : []),
		JSON.stringify(payload, null, 2),
		...(freeze && !freeze.result.reused ? freeze.lines : []),
		"Record only. No new user acceptance, closure or dirty clearing.",
	];
	expectSave(Buffer.byteLength(lines.join("\n")) < 60000, "Review preview too large.");
	const digest = inputDigest({
		op,
		freeze: freeze?.digest ?? null,
		file,
		stateHash,
		planText,
		meta,
		status,
		source: source?.text ?? null,
		after,
	});
	const prior = freeze?.edits.length ?? 0;
	const recheck = (written: number) =>
		(!freeze || freeze.recheck(Math.min(prior, written))) &&
		document(base, "state.json", true) === state &&
		document(base, file, true) === (written > prior ? after : status) &&
		document(docs.dir, docs.file!, true) === planText &&
		document(docs.dir, ".physgo-phase.json", true) === meta &&
		(!source || readAssessment(base, fields.path, allowRoot).text === source.text) &&
		change.recheck();
	const target = record(record(JSON.parse(after).plans)[plan]);
	return {
		digest,
		stateHash,
		recheck,
		edits: [...(freeze?.edits ?? []), { file, before: status, after }],
		publishSnapshot: freeze?.publishSnapshot,
		lines,
		title: `Review ${String(op)}`,
		result: {
			ok: true,
			written: true,
			plan,
			phase,
			status: payload.status,
			revision,
			...(reviewing ? { inputs_hash: record(target.content_review).inputs_hash } : { plan_hash: target.plan_hash }),
			...(review?.snapshotId ? { snapshot_id: review.snapshotId } : {}),
			acceptanceChanged: false,
		},
	};
}
