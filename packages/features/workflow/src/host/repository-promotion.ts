// Pure projection of an already authorized close. The caller verifies PLAN
// declarations, review coverage (including an old SUMMARY title) and acceptance.
import { createHash } from "node:crypto";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

type Input = {
	phase: string;
	plan: string;
	phaseDir: string;
	phaseName: string;
	planName: string;
	summaryTitle: string;
	summaryMd: string;
	entry: string;
	sectionHash: string;
	date: string;
	summary: string | null;
	context: string;
	phaseContext: string | null;
	declaredPlans?: readonly string[];
};
function check(ok: unknown, what = "ambiguous promotion document"): asserts ok {
	if (!ok) throw new Error(what);
}
const marker = /^<!-- phy-promotion: (\d+(?:\.\d+)*-\d{2}):([0-9a-f]{12}) -->$/;
const phaseHeading = /^##\s+Phase\s+(\d+(?:\.\d+)*)(.*)$/;
const planHeading = /^###\s+(\d+(?:\.\d+)*\s*-\s*\d+)(.*)$/;
const localHeading = /^##\s+(\d+(?:\.\d+)*\s*-\s*\d+)(.*)$/;
const annotation = /（[^（）]*(?:完成|已提升|人工确认)[^（）]*）\s*$/;
const pointer = /（完成，\d{4}-\d\d-\d\d 人工确认 → 已提升，见 [\d.]+-CONTEXT\.md）$/;
const max = 4 * 1024 * 1024;
function lines(text: string) {
	check(
		typeof text === "string" &&
			Buffer.byteLength(text) <= max &&
			!/[\p{Cs}\p{Cf}\p{Zl}\p{Zp}\u0000\u0085]/u.test(text),
	);
	const out = text.split(/\r\n|\r|\n/);
	if (!out.at(-1)) out.pop();
	check(out.length <= 100000);
	let fence = "";
	for (const s of out) {
		const row = s.trim();
		const delimiter = /^(~~~+|\x60{3,})/.exec(row)?.[1];
		if (delimiter) {
			if (!fence) fence = delimiter;
			else if (row.startsWith(fence) && row === delimiter) fence = "";
		}
		// Reject markdown structures that could disguise an owner boundary.
		if (/^#{1,3}\s/.test(row) || row.includes("phy-promotion:")) check(!fence && !/^(?: {4}|\t)/.test(s));
		if (row.includes("<!--") || row.includes("-->")) check(/^<!--(?:(?!-->).)*-->$/.test(row));
		if (row.includes("phy-promotion:")) check(marker.test(row));
	}
	check(!fence);
	return out;
}
function render(rows: string[]) {
	const text = `${rows.join("\n")}\n`;
	check(Buffer.byteLength(text) <= max, "oversized promotion document");
	return text;
}
function trailing(rows: string[], at: number, min = 0) {
	while (at > min && !rows[at - 1].trim()) at--;
	return at;
}
function headingKey(match: RegExpExecArray) {
	check(
		/^\d{1,3}(?:\.\d{1,3}){0,4}\s*-\s*\d{1,2}$/.test(match[1]) && (!match[2] || /^[\s:：（]/u.test(match[2])),
		"invalid plan heading",
	);
	return normalizePlanKey(match[1]);
}
function allowed(key: string | undefined, x: Input): asserts key is string {
	check(
		key?.startsWith(`${x.phase}-`) && !key.endsWith("-00") && (!x.declaredPlans || x.declaredPlans.includes(key)),
		"undeclared plan section",
	);
}
function localIndex(rows: string[], x: Input) {
	const seen = new Set<string>();
	let start = -1,
		end = rows.length;
	for (const [i, s] of rows.entries()) {
		const line = s.trim();
		if (start >= 0 && end === rows.length && (/^#{1,2}\s/.test(line) || marker.test(line))) end = i;
		const match = localHeading.exec(line);
		if (!match) continue;
		const key = headingKey(match);
		allowed(key, x);
		check(!seen.has(key));
		seen.add(key);
		if (key === x.plan) start = i;
	}
	return { start, end };
}
function summaryText(x: Input, title: string) {
	const rows = x.summary === null ? [`${title} — SUMMARY`, "", "## 总览（phase 完成定稿时写）"] : lines(x.summary);
	const { start, end } = localIndex(rows, x);
	const clean = x.summaryTitle.replace(/^(?:0\d|[1-9]\d?)(?:\.\d+)*-\d{1,2}\s+/, "").trim();
	const body = lines(x.summaryMd.replace(/\n+$/, ""));
	check(
		body.some((line) => line.trim()) &&
			body.every(
				(line) =>
					!/^#{1,2}\s|^###\s+\d{1,3}(?:\.\d+)*\s*-\s*\d+|phy-plan-section-hash:|phy-promotion:/.test(line.trim()),
			),
		"invalid summary body",
	);
	const block = [`## ${x.plan} ${clean}`.trimEnd(), ...body, `> phy-plan-section-hash: ${x.sectionHash}`];
	if (start < 0) {
		rows.length = trailing(rows, rows.length);
		if (rows.length) rows.push("");
		rows.push(...block);
	} else {
		if (end < rows.length) block.push("");
		rows.splice(start, end - start, ...block);
	}
	return render(rows);
}
function findMarker(rows: string[], plan: string) {
	let location = -1,
		id = "";
	for (const [i, s] of rows.entries()) {
		const m = marker.exec(s.trim());
		if (!m || normalizePlanKey(m[1]) !== plan) continue;
		check(m[1] === plan && location === -1, "promotion_conflict");
		location = i;
		id = m[2];
	}
	return { location, id };
}
// Legacy content identifier. It never grants consent or authorizes a write.
function identity(plan: string, name: string, entries: string[]) {
	return createHash("sha1")
		.update([plan, name, ...entries].join("\0"))
		.digest("hex")
		.slice(0, 12);
}
function previous(rows: string[], x: Input) {
	const { start, end } = localIndex(rows, x);
	const { location, id } = findMarker(rows, x.plan);
	if (!id) {
		check(start < 0, "unmarked phase history");
		return;
	}
	check(start > 0 && location === start - 1, "promotion_conflict");
	const name = localHeading.exec(rows[start].trim())?.[2].trim() ?? "";
	const entries = rows.slice(start + 1, end).filter((s) => s.trim());
	check(entries.length && id === identity(x.plan, name, entries), "promotion_conflict");
	return { id, name };
}
function contextIndex(rows: string[], x: Input) {
	let phase = "",
		start = -1,
		end = rows.length,
		plan = -1,
		stop = rows.length;
	let nextPhase = rows.length,
		nextPlan = rows.length,
		errors = rows.length;
	const phases = new Set<string>(),
		plans = new Set<string>();
	for (const [i, s] of rows.entries()) {
		const line = s.trim();
		const at = i > 0 && marker.test(rows[i - 1].trim()) ? i - 1 : i;
		if (plan >= 0 && stop === rows.length && /^#{1,3}\s/.test(line)) stop = at;
		if (/^#{1,2}\s/.test(line)) {
			if (start >= 0 && end === rows.length) end = at;
			phase = "";
			if (line === "## 错误尝试索引") errors = at;
			const m = phaseHeading.exec(line);
			if (!m) continue;
			const id = normalizePhaseNumber(m[1]);
			check(id && !phases.has(id));
			phases.add(id);
			phase = id;
			if (id === x.phase) start = i;
			if (id.localeCompare(x.phase, "en", { numeric: true }) > 0) nextPhase = Math.min(nextPhase, at);
		}
		const heading = planHeading.exec(line);
		if (!heading) continue;
		const key = headingKey(heading);
		check(key && !plans.has(key));
		plans.add(key);
		if (phase === x.phase || key.startsWith(`${x.phase}-`)) {
			check(phase === x.phase, "plan outside its phase");
			allowed(key, x);
			if (key === x.plan) plan = i;
			if (key > x.plan) nextPlan = Math.min(nextPlan, at);
		}
	}
	return { start, end, plan, stop, nextPhase: Math.min(nextPhase, errors), nextPlan: Math.min(nextPlan, end) };
}
function append(rows: string[], x: Input, idx: ReturnType<typeof contextIndex>) {
	const bullet = `- ${x.date}：${x.entry}`;
	if (idx.plan >= 0) {
		const at = trailing(rows, idx.stop, idx.plan + 1);
		check(
			!rows.slice(idx.plan + 1, at).some((s) => s.replace(/^- \d{4}-\d\d-\d\d[：:]\s*/, "").trim() === x.entry),
			"Entry already recorded",
		);
		rows.splice(at, 0, bullet);
		return;
	}
	const block = [`### ${x.plan}`, bullet];
	if (idx.start < 0) block.unshift(`## Phase ${x.phase}`);
	const min = idx.start + 1;
	const at = trailing(rows, idx.start < 0 ? idx.nextPhase : idx.nextPlan, min);
	if (at > min && (idx.start < 0 || !planHeading.test(rows[at - 1].trim()))) block.unshift("");
	if (rows[at]?.trim()) block.push("");
	rows.splice(at, 0, ...block);
}

export function projectPromotion(x: Input) {
	const { phase, plan, date, entry } = x;
	const directory = /^PhysGo\/phases\/(\d+(?:\.\d+)*)(?:-([^/\\]+))?$/.exec(x.phaseDir);
	check(
		directory &&
			normalizePhaseNumber(directory[1]) === phase &&
			normalizePhaseNumber(phase) === phase &&
			normalizePlanKey(plan) === plan &&
			/-\d{2}$/.test(plan),
	);
	allowed(plan, x);
	check(
		/^[a-f0-9]{64}$/.test(x.sectionHash) &&
			/^\d{4}-\d\d-\d\d$/.test(date) &&
			new Date(date).toISOString().slice(0, 10) === date,
	);
	check(
		[x.summaryTitle, x.phaseName, entry].every(
			(s) => typeof s === "string" && !/[\p{C}\p{Zl}\p{Zp}]|phy-promotion:|<!--|-->/u.test(s),
		) && x.summaryTitle.trim(),
	);
	const title = `# Phase ${phase}${x.phaseName ? `: ${x.phaseName}` : ""}`;
	const summary = summaryText(x, title);
	const local = x.phaseContext === null ? [`${title} — Context`] : lines(x.phaseContext);
	const prior = previous(local, x);
	const rows = lines(x.context.trim() ? x.context : "# 项目工作上下文（CONTEXT）\n## 总览");
	const project = findMarker(rows, plan);
	let idx = contextIndex(rows, x);
	const phasePointer = `## Phase ${phase}（已提升 → 见 ${phase}-CONTEXT.md）`;
	const compact = idx.start >= 0 && rows[idx.start].includes("已提升");
	const annotated = idx.plan >= 0 && annotation.test(rows[idx.plan].trim());
	if (entry) check(entry.trim() && !prior && !project.id && !compact && !annotated, "already_promoted");
	if (compact || annotated || project.id) {
		check(prior && x.phaseContext !== null && prior.id === project.id, "promotion_conflict");
		if (compact)
			check(
				project.location === idx.start - 1 &&
					rows[idx.start].trim() === phasePointer &&
					idx.plan === -1 &&
					!rows.slice(idx.start + 1, idx.end).some((s) => s.trim()),
				"promotion_conflict",
			);
		else {
			const heading = rows[idx.plan]?.trim();
			const label = `### ${plan}${prior.name ? ` ${prior.name}` : ""}`;
			check(
				annotated &&
					project.location === idx.plan - 1 &&
					heading?.replace(pointer, "") === label &&
					heading.endsWith(`见 ${phase}-CONTEXT.md）`) &&
					!rows.slice(idx.plan + 1, idx.stop).some((s) => s.trim()),
				"promotion_conflict",
			);
		}
		return { summary, context: x.context, phaseContext: x.phaseContext, promotionId: null, alreadyPromoted: true };
	}
	if (entry) {
		append(rows, x, idx);
		idx = contextIndex(rows, x);
	}
	check(idx.start >= 0 && idx.plan > idx.start && idx.stop <= idx.end, "missing CONTEXT plan");
	const name = planHeading.exec(rows[idx.plan].trim())?.[2].trim() ?? "";
	const entries = rows.slice(idx.plan + 1, idx.stop).filter((s) => s.trim());
	check(entries.length && !entries.some((s) => s.includes("<!--")), "empty or managed plan history");
	const promotionId = identity(plan, name, entries);
	check(!prior || prior.id === promotionId, "promotion_conflict");
	const tag = `<!-- phy-promotion: ${plan}:${promotionId} -->`;
	if (!prior) {
		local.length = trailing(local, local.length);
		if (local.length) local.push("");
		local.push(tag, `## ${plan} ${name}`.trimEnd(), ...entries);
	}
	// Never discard unrelated prose or the next plan's marker on compression.
	const rest = [...rows.slice(idx.start + 1, idx.plan), ...rows.slice(idx.stop, idx.end)];
	if (rows[idx.start].includes("进行中") && !rest.some((s) => s.trim()))
		rows.splice(idx.start, idx.end - idx.start, tag, phasePointer);
	else
		rows.splice(
			idx.plan,
			idx.stop - idx.plan,
			tag,
			`### ${plan}${name ? ` ${name}` : ""}（完成，${date} 人工确认 → 已提升，见 ${phase}-CONTEXT.md）`,
		);
	return {
		summary,
		context: render(rows),
		phaseContext: prior && x.phaseContext !== null ? x.phaseContext : render(local),
		promotionId,
		alreadyPromoted: !!prior,
	};
}
