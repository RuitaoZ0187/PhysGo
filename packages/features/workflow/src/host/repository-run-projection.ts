import { join } from "node:path";
import { existsSync, readdirSync } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { canonicalJson } from "./contract.ts";
import { expectSave } from "./repository-content-plan.ts";
import { document, type Row } from "./repository-plan.ts";
import type { resolveRun } from "./repository-run-source.ts";
import { safeRunPath } from "./repository-run-source.ts";

type Source = ReturnType<typeof resolveRun>;
const labels: Record<string, string> = {
	problem: "问题",
	target: "目标与成功判据",
	conventions: "约定",
	anchors: "已知锚",
	plan_goal: "大目标",
	plan_small_goals: "小目标（验证点）",
	plan_work_path: "工作路径",
	plan_method: "方法指引",
	criteria: "完成标准",
	specialist: "专项计划",
	candidate_refs: "候选工件（audit_only；仅本 prompt 输入，不写入输出记录）",
};
const taskLines: Record<string, string> = {
	execute: "按已批准计划执行并交付可核验工件；遵守角色/写集/最小 diff/单一写者边界。",
	blind: "仅依据下方投影独立完成；只使用本简报内容，不读取投影之外的材料。",
	audit: "按候选工件做独立审计；候选引用仅在 prompt 内作为审查输入，不写入输出记录。",
	evidence: "只读证据核查；不修改文件；每条结论附可定位证据（路径/行号/节/式/表/图）。",
};
const limits = [
	"子代理看不到主会话上下文；只按本简报工作。",
	"达到停止条件（无新证据、同错重复、连续无进展、上下文预算预警、范围变化）时先停并写最小交接/报告，不自动重派/拆单/无界续谈。",
	"遵守角色/写集/输出/停止条件；用户当次指令与 skill 强制纪律/安全门优先于软思考，冲突显式报告并给安全替代/请求确认。",
	"无强制派发/token 上限、无新增 deny/ask；可测 provider usage 才记录，未测标未测、不把本地字节折算 token/缓存。",
];
export function planFields(section: string) {
	const fields = new Map<string, string>();
	let active = "";
	for (const line of section.split("\n")) {
		const m =
			/^\s*(?:-\s+)?(?:\*\*)?(大目标|小目标(?:（验证点）|验证点)?|工作路径|方法(?:指引)?|完成标准)(?:\*\*)?\s*[:：]\s*(.*)$/u.exec(
				line,
			);
		if (m) {
			active = m[1].replace(/^小目标.*$/, "小目标").replace(/^方法指引$/, "方法");
			fields.set(active, m[2].trim());
		} else if (active && /^\s*[-*]\s+\S/.test(line))
			fields.set(active, [fields.get(active), line.trim()].filter(Boolean).join("\n"));
		else active = "";
	}
	return fields;
}
function extract(text: string, tag: RegExp) {
	const stripped = text.replace(/\r\n?/g, "\n").replace(/^---\s*\n[\s\S]*?\n---\s*(?:\n|$)/, "");
	const sections = stripped.split(/^#{1,6}\s+/m).slice(1);
	for (const item of sections) {
		const [title, ...body] = item.split("\n");
		if (tag.test(title) && body.join("\n").trim()) return body.join("\n").trim();
	}
	return "";
}
const answer =
	/(?:答案\s*[:：]|標準答案|标准答案|answer\s*[:：]|(?:reference|golden|final|expected)[ _-]?answer|作者预测|author[ _-]?prediction|leak[ _-]?seed|嵌入答案|泄露种子|^\s*(?:[-*]\s*)?(?:最终结果|final\s+result|结论|conclusion|解答|solution)\s*[:：])/im;
const withheld =
	/(?:承重选择|预注册分支|推导路线|前序对话|\bBLIND\.md\b|\bAUDIT\.md\b|load[ _-]?bearing[ _-]?choices?)/i;
const forbidden = /(?:candidates[/\\]|derivation-[A-Za-z0-9_.-]+\.tex|(?:^|\s)(?:PhysGo|work|\.\.)[/\\])/i;
type Ref = { path: string; sha256: string; bytes: number };
export function projectBrief(base: string, src: Source, purpose: string, allow: (dir: string) => boolean) {
	let remaining = 16 * 1024 * 1024;
	const refs: Ref[] = [];
	function capture(path: string) {
		const text = document(base, path, true);
		const bytes = Buffer.byteLength(text);
		remaining -= bytes;
		expectSave(remaining >= 0, "Oversized brief inputs");
		refs.push({ path: `PhysGo/${path}`, sha256: sha256Hex(text), bytes });
		return text;
	}
	capture(src.planFile);
	const specialist = src.specialist.items.map((i) => ({ kind: i.kind, path: i.path }));
	let brief = "";
	for (const i of specialist) {
		const text = capture(i.path.slice(7));
		if (i.kind === "derivation") brief = text;
	}
	const candidates: string[] = [];
	if (purpose !== "blind" && (purpose === "audit" || brief)) {
		const folder = join(src.phaseDir, "work", "candidates");
		if (existsSync(join(base, folder))) {
			expectSave(allow(join(base, folder)), "Candidate directory denied");
			const files = readdirSync(join(base, folder))
				.filter((n) => n.endsWith(".tex"))
				.sort();
			expectSave(files.length < 128, "Too many candidates");
			for (const file of files) {
				expectSave(
					safeRunPath(file) && /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,150}\.tex$/u.test(file),
					"Unsafe candidate name",
				);
				const path = join(folder, file);
				capture(path);
				candidates.push(`PhysGo/${path}`);
			}
		}
	}
	refs.sort((a, b) => (a.path < b.path ? -1 : a.path === b.path ? 0 : 1));
	const fields = planFields(src.sectionText),
		goal = fields.get("大目标") ?? "";
	const problem = extract(brief, /^\s*1(?:[.、\s]|$)|现象与问题|问题与目标|^\s*问题\s*$/) || goal;
	const target = src.planSection.criteria.map((c) => `- ${c.id}: ${c.text}`).join("\n");
	const omitted: string[] = [];
	let projection: Row;
	let leak = "low";
	if (purpose === "blind") {
		const conventions = extract(brief, /^\s*4(?:[.、\s]|$)|记号|约定|符号/);
		const anchors = extract(brief, /^\s*5(?:[.、\s]|$)|锚|预期行为/);
		const visible = [problem, conventions, anchors, target].join("\n");
		expectSave(
			brief &&
				problem &&
				conventions &&
				anchors &&
				!answer.test(visible) &&
				!answer.test(src.sectionText) &&
				!withheld.test(visible) &&
				!forbidden.test(visible),
			"Cannot separate blind inputs",
			"brief_leak_detected",
		);
		projection = { problem, target, conventions, anchors };
		omitted.push(
			"brief_load_bearing_and_route_sections_withheld",
			"candidate_and_log_artifacts_withheld",
			"source_paths_withheld_from_blind_prompt",
		);
	} else if (purpose === "audit") {
		expectSave(candidates.length, "No candidate artifact", "brief_candidate_missing");
		projection = { problem, target, specialist, candidate_refs: candidates };
		omitted.push("audit_candidate_refs_prompt_only_not_in_record_or_output");
		leak = answer.test(src.sectionText) || withheld.test(src.sectionText) ? "high" : "medium";
	} else {
		projection = {
			problem,
			plan_goal: goal,
			plan_small_goals: fields.get("小目标"),
			plan_work_path: fields.get("工作路径"),
			plan_method: fields.get("方法"),
			criteria: src.planSection.criteria,
			specialist: [...specialist, ...candidates.map((path) => ({ kind: "candidate", path }))],
		};
		if (answer.test(src.sectionText) || withheld.test(src.sectionText)) leak = "high";
	}
	const display = purpose === "audit" || purpose === "blind" ? refs.map((r) => ({ ...r, path: "<redacted>" })) : refs;
	return { projection, omitted, leak, refs: display, digest: sha256Hex(canonicalJson(refs)), warnings: src.warnings };
}

// brief-v1 text is protocol data. A change of spacing changes submission verification.
export function renderBrief(meta: Row, project: ReturnType<typeof projectBrief>) {
	const purpose = String(meta.purpose),
		evidence = purpose === "evidence";
	const lines = ["# PhysGo run-plan brief（brief-v1）", `- plan: ${meta.plan_key}`];
	for (const k of [
		"purpose",
		"role",
		"task_mode",
		"criterion",
		"isolation_level",
		"dispatch_mode",
		"review_mode",
		"milestone_risk",
	])
		if (k === "criterion" || meta[k]) lines.push(`- ${k}: ${meta[k] ?? "-"}`);
	lines.push("", "## 任务", taskLines[purpose], "", "## 投影");
	for (const [key, label] of Object.entries(labels)) {
		const item = project.projection[key];
		const body = Array.isArray(item)
			? item
					.map((v) =>
						typeof v === "string"
							? `- ${v}`
							: key === "criteria"
								? `- ${v.id}: ${v.text}`
								: `- ${canonicalJson(v)}`,
					)
					.join("\n")
			: String(item ?? "").trim();
		if (body) lines.push(`### ${label}`, body, "");
	}
	function list(title: string, rows: string[]) {
		if (rows.length) lines.push(`## ${title}`, ...rows.map((r) => `- ${r}`), "");
	}
	if (purpose !== "blind") {
		list(
			"来源",
			project.refs
				.filter((r) => r.path !== "<redacted>")
				.map((r) => `${r.path} (sha256=${r.sha256.slice(0, 12)}..., bytes=${r.bytes})`),
		);
		list("省略", project.omitted);
	}
	list("警告", project.warnings);
	list("限制与停止条件", limits);
	lines.push(
		evidence
			? "输出：只读证据；不得为交付新建文件；按 physgo_return 信封返回 status 与 evidence/定位。"
			: "输出：按 physgo_return 信封返回；artifact 须把产物真实落盘并回报 files_written 路径。",
		"",
	);
	const prompt = lines.join("\n");
	expectSave(!/[\p{Cf}\p{Cs}\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u.test(prompt), "Unsafe brief text");
	const submission = [
		prompt,
		"",
		"【派发契约（由 roles.yml 注入，不可省）】",
		'- 回报格式：遵守 physgo_return 信封——结论、证据（路径/行号）、状态与判据分开写；禁止把"没查到"写成"没有"。',
		"- child-artifact-gate：产物必须落盘才算完成（写出文件并回报其路径）；只在回复里贴内容不算交付。",
		evidence
			? "- 任务类型：evidence（只读证据，不要求交付工件）。不要为了“交付”新建文件；physgo_return 必须含 status 与 evidence（或 citations/locators）列表，每条写「断言 → 原文定位（节/式/表/图/页码/行号）→ 原文引句」。只读任务允许且应当只返回引文与定位；汇总、定级与报告由主会话负责。"
			: "- 任务类型：artifact（要求交付工件）。physgo_return 必须含 status、summary 与 files_written；files_written 里的路径必须真实落盘（绝对路径，或相对调用方会话 cwd），文件需存在、可读、非空。只有文件核验通过时才可写 status: completed；只在回复里贴内容不算交付。",
	].join("\n");
	return { prompt, submission };
}
