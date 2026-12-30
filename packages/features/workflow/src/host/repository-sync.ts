import { join } from "node:path";
import { WorkflowOperationError } from "../engine/contracts/ports.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { inputDigest, isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import {
	document,
	documentHash,
	initialPhaseStatus,
	phaseDirectories,
	phaseDocuments,
	type Row,
} from "./repository-plan.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

type Patch = { op: "plan"; phaseId: string; planId: string; before: string; after: string };
function validText(v: unknown): v is string {
	return (
		typeof v === "string" &&
		!!v.trim() &&
		Buffer.from(v).toString() === v &&
		v.length <= 32000 &&
		!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v.replace(/\r?\n|\t/g, ""))
	);
}
type Change = Patch | { op: "plan"; phaseId: string; content: string } | { op: "phase_sync_plan"; phaseId: string };
export function planChange(input: unknown): Change | undefined {
	if (!isPlainObject(input) || Object.keys(input).length !== 2 || !validateNoForbiddenKeys(input).ok) return;
	const payload = isPlainObject(input.payload) ? input.payload : undefined;
	const raw = input.op === "phase_sync_plan" ? input.phase : payload?.phaseId;
	if (typeof raw !== "string" || !/^\d{1,2}(?:\.\d{1,3}){0,4}$/.test(raw)) return;
	const phaseId = normalizePhaseNumber(raw);
	if (!phaseId) return;
	if (input.op === "phase_sync_plan") return { op: input.op, phaseId };
	if (input.op !== "plan" || !payload) return;
	const { content, before, after } = payload;
	if (Object.keys(payload).length === 2 && validText(content)) return { op: input.op, phaseId, content };
	const planId = normalizePlanKey(payload.planId);
	if (
		Object.keys(payload).length === 4 &&
		planId &&
		planId.startsWith(phaseId + "-") &&
		validText(before) &&
		validText(after) &&
		before !== after
	)
		return { op: input.op, phaseId, planId, before, after };
}
function reviseSection(prior: ReturnType<typeof phaseDocuments>, change: Patch, version?: string) {
	const { planId, before, after } = change;
	if (!version || version !== prior.version())
		throw new WorkflowOperationError(
			"CONFLICT",
			"PLAN or phase version missing or changed. Inspect target=plan for " +
				planId +
				" again before proposing edits.",
		);
	const section = prior.plans.get(planId),
		source = prior.sharedText;
	if (!source || !section?.content || section.start === undefined)
		throw new WorkflowOperationError("CONFLICT", "Expected one unambiguous shared PLAN section.");
	const raw = source.slice(section.start, section.end);
	const eol = raw.includes("\r\n") ? "\r\n" : "\n";
	const needle = before.replace(/\r?\n/g, eol),
		replacement = after.replace(/\r?\n/g, eol);
	const at = raw.indexOf(needle);
	if (
		at < 0 ||
		at !== raw.lastIndexOf(needle) ||
		at <= raw.indexOf("\n") ||
		needle === replacement ||
		(eol === "\r\n" && /(?<!\r)\n/.test(raw)) ||
		/<!--|-->/.test(needle + replacement) ||
		raw.lastIndexOf("<!--", at) > raw.lastIndexOf("-->", at) ||
		/^\s*#{1,6}\s/m.test(replacement)
	)
		throw new WorkflowOperationError(
			"CONFLICT",
			"Match one unique passage in the inspected section body. For headings, comments or cross-section changes review the full PLAN separately.",
		);
	const start = section.start + at;
	const candidate = source.slice(0, start) + replacement + source.slice(start + needle.length);
	if (!validText(candidate))
		throw new WorkflowOperationError("INVALID_INPUT", "The proposed PLAN exceeds format or size limits.");
	return candidate;
}
function check(ok: unknown): asserts ok {
	if (!ok) throw new Error("Invalid plan or phase metadata");
}
const filled = (value: unknown) => typeof value === "string" && !!value.trim();
const revision = (value: unknown) =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
function acceptance(data: unknown) {
	check(isPlainObject(data) && typeof data.accepted_by_user === "boolean");
	check(data.accepted_by_user ? filled(data.accepted_at) : data.accepted_at == null);
	if (data.override != null) {
		const o = data.override;
		check(isPlainObject(o) && filled(o.reason) && filled(o.at));
		if (o.exemptions != null) checkList(o.exemptions, (e) => check(filled(e.reason)));
	}
}
function checkList(values: unknown, validate: (v: Row) => void) {
	check(Array.isArray(values) && values.length);
	const seen = new Set();
	for (const v of values) {
		check(isPlainObject(v) && filled(v.criterion_id) && !seen.has(v.criterion_id));
		seen.add(v.criterion_id);
		validate(v);
	}
}
function result(data: Row) {
	check(["pass", "fail", "inconclusive"].includes(String(data.status)) && typeof data.status === "string");
	check(Array.isArray(data.evidence) && data.evidence.length && data.evidence.every(filled));
}
function judgement(entry: Row, stale: boolean) {
	let changed = false;
	for (const key of ["assessment", "acceptance"]) {
		const value = entry[key];
		if (value == null) continue;
		check(isPlainObject(value));
		if (key === "acceptance") acceptance(value);
		else {
			result(value);
			check((value.source === "ai-assisted" || value.source === "mechanical") && filled(value.updated_at));
			check(value.provisional === undefined || typeof value.provisional === "boolean");
			if (value.reviewed_by !== undefined)
				check(
					!value.provisional &&
						(value.reviewed_by === "phy-code-review" || value.reviewed_by === "phy-derivation-review"),
				);
			if (value.criteria != null) checkList(value.criteria, result);
		}
		check(value.stale === undefined || typeof value.stale === "boolean");
		check(value.stale_reason === undefined || typeof value.stale_reason === "string");
		if (stale && !value.stale && (key === "assessment" || value.accepted_by_user || changed)) {
			changed = true;
			value.stale = true;
			value.stale_reason = "plan_changed";
		}
	}
	return changed;
}
function sectionHash(content: string) {
	return sha256Hex(
		content
			.split("\n")
			.map((line) => line.trimEnd())
			.join("\n")
			.trimEnd(),
	);
}
function sync(
	docs: ReturnType<typeof phaseDocuments>,
	phaseId: string,
	text: string,
	prior?: ReturnType<typeof phaseDocuments>,
	priorText?: string | null,
) {
	const status: Row = docs.status ?? initialPhaseStatus();
	check(
		status.schema_version === 1 &&
			!status.archived &&
			!status.archive &&
			!docs.meta?.archived &&
			!docs.meta?.archive_ref,
	);
	check(isPlainObject(status.plans) && isPlainObject(status.session));
	acceptance(status.phase_acceptance);
	check(isPlainObject(status.phase_acceptance) && !status.phase_acceptance.accepted_by_user);
	check(status.phase_acceptance.stale === undefined || typeof status.phase_acceptance.stale === "boolean");
	check(
		status.phase_acceptance.stale_reason === undefined || typeof status.phase_acceptance.stale_reason === "string",
	);
	const session = status.session;
	check(typeof session.dirty === "boolean" && revision(session.last_saved_revision));
	const rev = session.revision === undefined ? 0 : session.revision;
	check(typeof rev === "number" && revision(rev));
	check(status.plan_decl_hash == null || typeof status.plan_decl_hash === "string");
	if (status.orphaned_plans != null) {
		check(isPlainObject(status.orphaned_plans));
		for (const entry of Object.values(status.orphaned_plans))
			check(
				isPlainObject(entry) &&
					isPlainObject(entry._migrated) &&
					filled(entry._migrated.at) &&
					filled(entry._migrated.from_plan_key),
			);
	}
	const decl = sha256Hex(
		[docs.meta?.primary_type, docs.declarationSubtypes.join(","), [...docs.plans.keys()].join(" ")].join("|"),
	);
	check(status.plan_shared_hash == null || typeof status.plan_shared_hash === "string");
	const declChanged = status.plan_decl_hash != null && status.plan_decl_hash !== decl;
	// Old status files only carry the type and ordered ID digest. A matching old
	// plan or ID prefix proves that a simple append didn't alter those types.
	const baseline = status.plan_shared_hash ?? prior?.sharedHash;
	const ids = [...docs.plans.keys()];
	const idsOnly =
		declChanged &&
		(status.plan_shared_hash != null ||
			[
				prior ? [...prior.plans.keys()] : [],
				Object.keys(status.plans),
				...ids.slice(0, -1).map((_, i) => ids.slice(0, i + 1)),
			].some(
				(keys) =>
					sha256Hex([docs.meta?.primary_type, docs.declarationSubtypes.join(","), keys.join(" ")].join("|")) ===
					status.plan_decl_hash,
			));
	const sharedChanged = (baseline != null && docs.sharedHash !== baseline) || (declChanged && !idsOnly);
	const oldWhole = priorText ? sha256Hex(priorText) : undefined;
	const whole = sha256Hex(text);
	const changed: string[] = [];
	const normalized: Row = {};
	for (const [key, entry] of Object.entries(status.plans)) {
		const id = normalizePlanKey(key);
		check(id);
		check(id.startsWith(`${phaseId}-`) && !Object.hasOwn(normalized, id) && isPlainObject(entry));
		check(entry.plan_hash === undefined || typeof entry.plan_hash === "string");
		const section = docs.plans.get(id)?.content;
		const hash = section ? sectionHash(section) : undefined;
		const old = prior?.plans.get(id)?.content;
		const stale =
			sharedChanged ||
			(entry.plan_hash !== undefined &&
				(!hash || (entry.plan_hash !== hash && entry.plan_hash !== whole && entry.plan_hash !== oldWhole))) ||
			(prior !== undefined && (!old || sectionHash(old) !== hash));
		if (judgement(entry, stale)) changed.push(id);
		if (hash) entry.plan_hash = hash;
		else delete entry.plan_hash;
		normalized[id] = entry;
	}
	status.plans = normalized;
	status.plan_decl_hash = decl;
	status.plan_shared_hash = docs.sharedHash;
	session.revision = rev + 1;
	const after = `${JSON.stringify(status, null, 2)}\n`;
	check(Buffer.byteLength(after) <= 4 * 1024 * 1024);
	return { after, revision: rev + 1, sharedChanged, declChanged, changed: changed.sort() };
}

export function previewPlan(base: string, change: Change, planReads?: Map<string, string>) {
	const { phaseId } = change;
	const phase = phaseDirectories(base).find((p) => p.phaseId === phaseId);
	check(phase);
	const prior = phaseDocuments(base, phase);
	const local = "planId" in change ? change : undefined;
	const before = prior.sharedText ?? null;
	const text = local
		? reviseSection(prior, local, planReads?.get(local.planId))
		: "content" in change
			? change.content
			: before;
	const docs = change.op === "plan" && text ? phaseDocuments(base, phase, text) : prior;
	if (local && (docs.plans.size !== prior.plans.size || !docs.valid || docs.sharedHash !== prior.sharedHash))
		throw new WorkflowOperationError(
			"CONFLICT",
			"Cannot change PLAN structure through a single section edit. Review the full PLAN.",
		);
	check(docs.file && docs.valid && docs.meta?.schema_version === 1);
	check(["literature", "derivation", "computation", "general"].includes(String(docs.meta.primary_type)));
	check([...docs.plans.values()].every((p) => !!p.content));
	check(text && (!prior.file || prior.file === docs.file));
	if (change.op === "plan") {
		check(text !== before);
		if (before !== null) check(prior.valid && prior.plans.size > 0);
		for (const key of prior.plans.keys()) check(docs.plans.has(key));
	}
	const file = join("phases", phase.dirName, docs.file);
	const status = join("phases", phase.dirName, ".physgo-status.json");
	const oldStatus = docs.status ? document(base, status, true) : null;
	const next = sync(docs, phaseId, text, change.op === "plan" ? prior : undefined, before);
	if (local && (next.sharedChanged || next.changed.some((k) => k !== local.planId)))
		throw new WorkflowOperationError(
			"CONFLICT",
			"Review previous edits with phase_sync_plan before revising one section.",
		);
	// Invalidate outdated judgements before replacing PLAN. The recovery marker stays
	// until both writes have been read back under the same POSIX lock.
	const edits: { file: string; before: string | null; after: string }[] = [
		{ file: status, before: oldStatus, after: next.after },
	];
	if (change.op === "plan") edits.push({ file, before, after: text });
	const sources = [
		"state.json",
		"STATE.md",
		"PROJECT.md",
		"CONTEXT.md",
		"ROADMAP.md",
		join("phases", phase.dirName, ".physgo-phase.json"),
		status,
		file,
	];
	const read = (p: string) => documentHash(base, p);
	const inputs = sources.map(read);
	const digest = inputDigest({ inputs, change, edits });
	const recheck = (written: number) => {
		const now = phaseDirectories(base).find((p) => p.phaseId === phaseId);
		if (!now || now.dirName !== phase.dirName) return false;
		const latest = phaseDocuments(base, now);
		const expectedFile = written === edits.length ? docs.file : prior.file;
		if (latest.file !== expectedFile || [...latest.plans.values()].some((p) => !p.content)) return false;
		return sources.every((p, i) => {
			const update = edits.slice(0, written).find((e) => e.file === p);
			return read(p) === (update ? sha256Hex(update.after) : inputs[i]);
		});
	};
	const action = local
		? "修订 " + local.planId + " 并同步阶段状态"
		: change.op !== "plan"
			? "仅同步计划状态"
			: before === null
				? "新建计划并同步阶段状态"
				: "覆盖计划并同步阶段状态";
	const reviewSummary = [
		...(change.op === "plan" ? [`PhysGo/${file}`] : []),
		`PhysGo/${status} · revision ${next.revision - 1} → ${next.revision}`,
	];
	const list = (ids: string[]) => ids.slice(0, 8).join(", ") + (ids.length > 8 ? ` …（共 ${ids.length} 项）` : "");
	if (local)
		reviewSummary.push(
			"修订 " + local.planId,
			"− " + local.before.replace(/\r?\n/g, "\n− "),
			"+ " + local.after.replace(/\r?\n/g, "\n+ "),
		);
	else if (change.op === "plan") {
		const added: string[] = [],
			modified: string[] = [];
		for (const [key, plan] of docs.plans) {
			const previous = prior.plans.get(key);
			if (!previous) added.push(key);
			else if (sectionHash(previous.content ?? "") !== sectionHash(plan.content ?? "")) modified.push(key);
		}
		if (added.length) reviewSummary.push(`新增计划 · ${list(added)}`);
		if (modified.length) reviewSummary.push(`修改计划 · ${list(modified)}`);
		if (!added.length && !modified.length) reviewSummary.push("改动位于计划章节之外或仅涉及格式。");
		const key = added[0] ?? modified[0];
		const heading = key && docs.plans.get(key)?.title;
		if (heading)
			reviewSummary.push(
				`${key} · ${Array.from(heading).slice(0, 80).join("")}${Array.from(heading).length > 80 ? "…" : ""}`,
			);
	}
	if (next.sharedChanged) reviewSummary.push("共享前提变化或旧声明无法核实，请复核依赖这些前提的判断。");
	else if (next.declChanged) reviewSummary.push("计划编号或顺序已变化，请复核跨计划依赖；仅按已知变动标记过期。");
	if (local && next.changed.includes(local.planId))
		reviewSummary.push("旧判断仅作历史记录。重新使用前须复核，原验收不再有效。");
	reviewSummary.push(
		next.changed.length ? `以下计划的原评估将标为过期 · ${list(next.changed)}` : "不会将已有评估标为过期。",
		"保留历史评估，不新增批准、不执行计划、不验收。",
	);
	const lines = [
		`PhysGo/${file}`,
		`Synchronize PhysGo/${status} · revision ${next.revision}`,
		`Mark stale: ${next.changed.join(", ") || "none"}`,
		"Keep historical assessments. No new approval, execution or acceptance.",
		...(change.op === "plan" ? [before === null ? "Create PLAN" : "Replace PLAN", text] : []),
	];
	return {
		digest,
		stateHash: inputs[0],
		recheck,
		edits,
		lines,
		title: `Phase ${phaseId} · ${action}`,
		reviewSummary,
		result: {
			scope: change.op,
			...(local ? { planId: local.planId } : {}),
			phase_number: phaseId,
			revision: next.revision,
			staled_on_plan_change: next.changed,
			written: true,
			file: `PhysGo/${file}`,
			statusFile: `PhysGo/${status}`,
		},
	};
}
