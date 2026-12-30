import { dirname, join } from "node:path";
import { existsSync, lstatSync, readdirSync } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { inputDigest, isPlainObject } from "./contract.ts";
import { expectSave } from "./repository-content-plan.ts";
import { document, optionalDocument, phaseDirectories, phaseDocuments, type Row, record } from "./repository-plan.ts";
import { normalizePlanKey } from "./repository-views.ts";

export function safeRunPath(path: string) {
	return path
		.split("/")
		.every(
			(part) =>
				part.length > 0 &&
				!part.startsWith(".") &&
				!/[\\:\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(part) &&
				!/(?:^|[-_. ])(?:private|secrets?|passwd|passwords?|credentials?|auth|cookies?|tokens?|api[-_]?key|id_(?:rsa|dsa|ecdsa|ed25519)|env|models(?:-store)?|oauth|wallet|keys?|backup|ssh|gnupg|sessions?|accounts?|logs?|cache|raw)(?:$|[-_. ])/i.test(
					part,
				),
		);
}
export function runKey(value: unknown) {
	expectSave(
		typeof value === "string" && /^\d{1,3}(?:\.\d{1,3}){0,4}-\d{1,2}$/.test(value.trim()),
		"Expected plan NN-NN",
		"INVALID_INPUT",
	);
	const key = normalizePlanKey(value);
	expectSave(key && !key.endsWith("-00"), "Invalid plan id", "INVALID_INPUT");
	return key;
}

function criteria(text: string) {
	const lines = text.split("\n");
	const index = lines.findIndex((l) => /^\s*(?:-\s+)?(?:\*\*)?完成标准(?:\*\*)?\s*[:：]/.test(l));
	expectSave(index >= 0, "Missing completion criteria");
	const items = [lines[index].replace(/^[^:：]*[:：]/, "")];
	for (const l of lines.slice(index + 1)) {
		if (
			!/^\s*[-*]\s+\S/.test(l) ||
			/^\s*-\s+(?:\*\*)?(?:大目标|小目标(?:（验证点）|验证点)?|工作路径|方法(?:指引)?)(?:\*\*)?\s*[:：]/.test(l)
		)
			break;
		items.push(l);
	}
	let auto = 0;
	return items
		.map((v) => v.trim().replace(/^[-*]\s+/, ""))
		.filter(Boolean)
		.map((value) => {
			const m = /^C?(\d+)\s*[.、:)：]\s*(.+)$/.exec(value);
			return { id: `C${m ? Number(m[1]) : ++auto}`, text: (m?.[2] ?? value).trim() };
		});
}

// In section 8, changing a CODE-PLAN chunk status is normal execution, not contract drift.
function codeContract(text: string) {
	let inside = false,
		column = -1;
	return sha256Hex(
		text
			.replace(/\r\n?/g, "\n")
			.replace(/\n$/, "")
			.split("\n")
			.map((line) => {
				if (line.startsWith("## ")) {
					inside = /^##\s+8(?:[.\s]|$)/.test(line.trim());
					column = -1;
				}
				if (!inside || !line.trim().startsWith("|")) return line;
				const cells = line.split("|");
				if (column < 0) column = cells.findIndex((c) => c.trim().toLowerCase() === "status");
				let i = column;
				if (i < 0 || i >= cells.length) {
					i = cells.length - 2;
					while (i > 0 && !cells[i].trim()) i--;
				}
				if (
					i > 0 &&
					["pending", "in-progress", "in_progress", "done", "blocked", "review_pending", "not_started"].includes(
						cells[i].trim(),
					)
				)
					cells[i] = " status ";
				return cells.join("|");
			})
			.join("\n"),
	);
}
function artifact(base: string, path: string, kind: "code" | "derivation", allow: (p: string) => boolean) {
	expectSave(safeRunPath(path) && allow(dirname(join(base, path))), "Specialist outside allowed scope");
	const text = document(base, path, true);
	const header = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/.exec(text.replace(/\r\n?/g, "\n"));
	const fields = new Map<string, string>();
	const errors: string[] = [];
	let key = "";
	for (const line of (header?.[1] ?? "").split("\n")) {
		const match = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
		if (match) {
			key = match[1];
			if (fields.has(key)) errors.push("Duplicate approval metadata");
			fields.set(key, match[2].trim().replace(/^(["'])(.*)\1$/, "$2"));
		} else if (key && /^[ \t]/.test(line)) fields.set(key, `${fields.get(key)} ${line.trim()}`.trim());
	}
	const approval = Object.fromEntries(
		["status", "approved_by", "approved_at", "approval_quote", "approval_scope"].map((k) => [
			k,
			fields.get(k) ?? null,
		]),
	);
	if (approval.status !== "approved") errors.push("status is not approved");
	else {
		for (const [k, v] of Object.entries(approval))
			if (!v?.trim()) errors.push(`${k} is required when status=approved`);
		if (approval.approved_by !== "user") errors.push("approved_by must be user (agents cannot self-approve)");
		const at = approval.approved_at ?? "";
		if (
			!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(at) ||
			!Number.isFinite(Date.parse(at)) ||
			new Date(`${at.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== at.slice(0, 10)
		)
			errors.push("approved_at must be an ISO-8601 timestamp with timezone");
	}
	const sha256 = sha256Hex(text);
	return {
		kind,
		path: `PhysGo/${path}`,
		sha256,
		contract_sha256: kind === "code" ? codeContract(text) : sha256,
		approved: !errors.length,
		approval_errors: errors,
		approval,
	};
}
function archivedArtifacts(base: string, plan: string) {
	const root = join(base, "archived");
	if (!existsSync(root)) return false;
	let left = 2000;
	function visit(dir: string, depth: number): boolean {
		expectSave(depth <= 10, "Archive too deep");
		const names = readdirSync(dir);
		left -= names.length;
		expectSave(left >= 0, "Archive listing too large");
		return names.some((n) => {
			if (!depth && n !== plan && !n.startsWith(`${plan}-`)) return false;
			const child = join(dir, n);
			return lstatSync(child).isDirectory()
				? visit(child, depth + 1)
				: depth > 0 && (n === "CODE-PLAN.md" || n === `${plan}-PHYSICS-BRIEF.md`);
		});
	}
	return visit(root, 0);
}
export function resolveRun(base: string, key: string, allow: (p: string) => boolean = () => true) {
	const phase = key.split("-")[0];
	const p = phaseDirectories(base).find((v) => v.phaseId === phase);
	expectSave(p, "Phase not found");
	const phaseDir = join("phases", p.dirName);
	expectSave(
		allow(base) &&
			allow(join(base, phaseDir)) &&
			safeRunPath(phaseDir) &&
			!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(phaseDir),
		"Phase outside allowed scope",
	);
	const docs = phaseDocuments(base, p),
		section = docs.plans.get(key);
	expectSave(docs.file || docs.plans.size, "No phase PLAN document", "PLAN_MISSING");
	expectSave(docs.valid && docs.file && section?.content, "Missing or invalid declared PLAN section");
	const planFile = join(phaseDir, docs.file);
	const planSha256 = sha256Hex(document(base, planFile, true));
	const planSectionSha256 = sha256Hex(
		section.content
			.split("\n")
			.map((l) => l.trimEnd())
			.join("\n")
			.trimEnd(),
	);
	const planSection = {
		id: key,
		title: (section.title ?? "").replace(/^(?:0\d|[1-9]\d?)(?:\.\d+)*-\d{1,2}\s+/, ""),
		criteria: criteria(section.content),
		soloSmallTask: !/(?:independent review required|requires? independent review|(?:须|需要?)独立复[核审])/i.test(
			section.content,
		),
	};
	const errors: string[] = [],
		warnings: string[] = [];
	const accepted = Object.entries(record(docs.status?.plans)).some(
		([id, item]) => normalizePlanKey(id) === key && record(record(item).acceptance).accepted_by_user === true,
	);
	let statusPlanEntry: Row | undefined;
	for (const [id, item] of Object.entries(record(docs.status?.plans))) {
		if (normalizePlanKey(id) === key && isPlainObject(item)) statusPlanEntry = item;
	}
	const statusPlanHash =
		typeof statusPlanEntry?.plan_hash === "string" && statusPlanEntry.plan_hash.length > 0
			? statusPlanEntry.plan_hash
			: null;
	// Initial plans may lack an assessment entry. Neither hash form grants
	// execution authority. Rebinding still requires the exact section hash.
	const planHashApproved = statusPlanHash === planSectionSha256;
	const versionBinding =
		statusPlanHash === null
			? "unrecorded"
			: planHashApproved
				? "section"
				: statusPlanHash === planSha256
					? "legacy_document"
					: "mismatch";
	if (versionBinding === "mismatch")
		errors.push(
			"Recorded plan_hash does not match this PLAN section or document. Verify the revised scope and approval.",
		);
	if (
		accepted ||
		docs.meta?.schema_version !== 1 ||
		docs.meta?.archived ||
		docs.status?.archived ||
		docs.meta?.archive_ref ||
		docs.status?.archive ||
		record(docs.status?.phase_acceptance).accepted_by_user === true
	)
		errors.push("Archived, accepted or unsupported phase");
	const code = join(phaseDir, "work", "code");
	const names = existsSync(join(base, code)) ? readdirSync(join(base, code)) : [];
	expectSave(names.length <= 1000, "Too many code directories");
	const plans = names
		.sort()
		.filter((n) => (n === key || n.startsWith(`${key}-`)) && existsSync(join(base, code, n, "CODE-PLAN.md")));
	expectSave(plans.length <= 8, "Ambiguous code plans");
	const items = plans.map((n) => {
		expectSave(!/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(n), "Invalid code path");
		return artifact(base, join(code, n, "CODE-PLAN.md"), "code", allow);
	});
	const brief = join(phaseDir, "work", "derivation", `${key}-PHYSICS-BRIEF.md`);
	const hasBrief = existsSync(join(base, brief));
	if (hasBrief) items.push(artifact(base, brief, "derivation", allow));
	const mixed = !!plans.length && hasBrief;
	const specialist = {
		kind: mixed ? "mixed" : plans.length ? "code" : hasBrief ? "derivation" : "none",
		items,
		approved: items.every((i) => i.approved),
		mixed,
	};
	if (mixed) warnings.push("mixed plan：同时存在 CODE-PLAN 与 PHYSICS-BRIEF；按 criterion 分派，串行写。");
	if (plans.length > 1) errors.push("Ambiguous CODE-PLAN");
	if (!items.length && archivedArtifacts(base, key)) errors.push("Archived plan. Reopen before execution.");
	for (const item of items) if (!item.approved) errors.push(`${item.path}: ${item.approval_errors.join("; ")}`);
	const runDir = join(phaseDir, "work", "run", key),
		statePath = join(runDir, "RUN-STATE.json"),
		reportPath = join(runDir, "RUN-REPORT.md");
	for (const n of [join(phaseDir, "work"), join(phaseDir, "work", "run"), runDir])
		if (existsSync(join(base, n))) expectSave(allow(join(base, n)), "Run path outside allowed scope");
	const read = (file: string) => optionalDocument(base, file);
	const state = read(statePath),
		report = read(reportPath);
	let data: Row | undefined;
	if (state !== null) {
		try {
			const raw: unknown = JSON.parse(state);
			if (isPlainObject(raw)) data = raw;
		} catch {}
		if (
			!data ||
			data._corrupt ||
			data.schema_version !== 1 ||
			data.plan_key !== key ||
			data.phase !== phase ||
			!isPlainObject(data.cursor) ||
			!isPlainObject(data.baseline) ||
			!Array.isArray(data.dispatches) ||
			!Array.isArray(data.checkpoints) ||
			!isPlainObject(data.delivery)
		)
			errors.push("Invalid RUN-STATE");
	}
	if (state === null && report !== null) errors.push("Unowned RUN-REPORT");
	const project = read("PROJECT.md");
	const declarations = project?.match(/^[ \t]*-[ \t]*mode[ \t]*:.*$/gm) ?? [];
	if (declarations.length > 1 || declarations.some((line) => !/:\s*(?:free|standard)\s*$/.test(line)))
		errors.push("Invalid or ambiguous project mode");
	const free = /^\s*-\s*mode\s*:\s*free\s*$/m.test(project ?? "");
	const stateHash = sha256Hex(document(base, "state.json", true));
	const hash = inputDigest({
		stateHash,
		project,
		mirror: read("STATE.md"),
		meta: read(join(phaseDir, ".physgo-phase.json")),
		status: read(join(phaseDir, ".physgo-status.json")),
		phaseDir,
		key,
		planFile,
		planSha256,
		specialist,
		errors: errors.filter((e) => e !== "Unowned RUN-REPORT"),
	});
	return {
		key,
		phase,
		base,
		phaseDir,
		planFile,
		planSha256,
		planSectionSha256,
		planSection,
		sectionText: section.content,
		specialist,
		errors,
		warnings,
		runDir,
		statePath,
		reportPath,
		state,
		report,
		data,
		free,
		stateHash,
		hash,
		statusPlanHash,
		versionBinding,
		planHashApproved,
	};
}

export function compareRun(source: ReturnType<typeof resolveRun>) {
	const { data, errors, planSha256, planSectionSha256, specialist } = source;
	const drift: Row[] = [];
	if (data) {
		const base = record(data.baseline);
		function compare(kind: string, expected: unknown, actual: string, path?: string) {
			if (expected !== actual)
				drift.push({
					kind,
					...(path ? { path } : {}),
					expected: typeof expected === "string" ? expected.slice(0, 120) : null,
					actual,
				});
		}
		compare("plan_changed", base.plan_sha256, planSha256);
		compare("plan_section_changed", base.plan_section_sha256, planSectionSha256);
		compare("plan_file_changed", base.plan_file, `PhysGo/${source.planFile}`);
		const prior = record(base.specialist);
		const items = Array.isArray(prior.items) ? prior.items.map(record) : [];
		if (!Array.isArray(prior.items) || prior.kind !== specialist.kind || items.length !== specialist.items.length)
			drift.push({ kind: "specialist_changed" });
		else
			for (const item of specialist.items) {
				const old = items.find((r) => r.path === item.path);
				compare("specialist_changed", old?.contract_sha256 ?? old?.sha256, item.contract_sha256, item.path);
				if (old?.approved !== item.approved) drift.push({ kind: "specialist_approval_changed", path: item.path });
			}
	}
	const gate = errors.length || drift.length ? "blocked" : data ? "ready" : "needs_init";
	return { gate, drift };
}

// Bounded, read-only scan of other RUN-STATE.json files for shared budgets and
// explicit multi-plan authorization. It never resolves plans (a sibling plan may
// be mid-revision) and never writes.
export function listRunStates(base: string, allow: (p: string) => boolean = () => true) {
	const out: { key: string; phase: string; data: Row; rows: Row[] }[] = [];
	for (const phase of phaseDirectories(base)) {
		const runRoot = join(base, "phases", phase.dirName, "work", "run");
		if (!existsSync(runRoot)) continue;
		expectSave(allow(runRoot), "Run path outside allowed scope");
		const names = readdirSync(runRoot).filter((n) => /^\d{1,3}(?:\.\d{1,3}){0,4}-\d{1,2}$/.test(n));
		expectSave(names.length <= 500, "Too many run records");
		for (const name of names.sort()) {
			const dir = join(runRoot, name);
			const statePath = join(dir, "RUN-STATE.json");
			if (!existsSync(statePath)) continue;
			expectSave(allow(dir), "Run path outside allowed scope");
			let data: Row;
			try {
				const raw: unknown = JSON.parse(
					document(base, join("phases", phase.dirName, "work", "run", name, "RUN-STATE.json"), true),
				);
				if (!isPlainObject(raw)) continue;
				data = raw;
			} catch {
				continue;
			}
			const rows = Array.isArray(data.dispatches) ? (data.dispatches as unknown[]).filter(isPlainObject) : [];
			out.push({ key: name, phase: phase.phaseId, data, rows });
		}
	}
	return out;
}

// Active means there is still live execution authority attached to the run:
// any non-stale running/unknown dispatch keeps the run active; otherwise a done
// cursor or a terminal delivery handoff (awaiting_acceptance / incomplete /
// blocked / partial) is historical. Failed runs land in those terminal delivery
// states; paused / not_started / in_progress / review_pending / blocked cursor
// remain active until reconciled or delivered.
export function runStateActive(data: unknown) {
	const state = record(data);
	const rows = Array.isArray(state.dispatches) ? state.dispatches.filter(isPlainObject).map(record) : [];
	if (rows.some((row) => (row.state === "running" || row.state === "unknown") && row.stale !== true)) return true;
	if (state._corrupt === true) return true;
	const cursor = record(state.cursor);
	const delivery = record(state.delivery);
	if (["done", "completed", "cancelled"].includes(String(cursor.state))) return false;
	if (["done", "completed", "cancelled"].includes(String(state.status))) return false;
	if (
		["awaiting_acceptance", "incomplete", "blocked", "partial", "failed", "done", "completed", "cancelled"].includes(
			String(delivery.status),
		)
	)
		return false;
	return true;
}

export function aggregateBudgetRows(
	base: string,
	key: string,
	data: unknown,
	rows: Row[],
	allow: (p: string) => boolean = () => true,
) {
	const budgetId = record(data).budget_id;
	if (typeof budgetId !== "string" || !budgetId.trim()) return rows;
	const all = [...rows];
	const active = activeOtherStates(base, key, allow).filter((other) => record(other.data).budget_id === budgetId);
	// Only the active, same-budgetId, explicitly multiPlan-authorized set shares
	// accounting; historical/completed or unauthorized runs never contribute.
	const authorized =
		active.length === 0 ||
		record(data).multi_plan === true ||
		active.some((other) => record(other.data).multi_plan === true);
	if (!authorized) return rows;
	for (const other of listRunStates(base, allow)) {
		if (other.key === key) continue;
		if (!active.some((item) => item.key === other.key && item.phase === other.phase)) continue;
		all.push(...other.rows);
	}
	return all;
}

export function otherRunStates(base: string, key: string, allow: (p: string) => boolean = () => true) {
	return listRunStates(base, allow).filter((item) => item.key !== key);
}

export function activeOtherStates(base: string, key: string, allow: (p: string) => boolean = () => true) {
	return otherRunStates(base, key, allow).filter((item) => runStateActive(item.data));
}

export function assertRunGroupAuthorization(
	base: string,
	key: string,
	data: unknown,
	allow: (p: string) => boolean = () => true,
) {
	const self = record(data);
	const active = activeOtherStates(base, key, allow);
	if (!active.length) return;
	const budgetId =
		typeof self.budget_id === "string" && self.budget_id.trim().length > 0 ? self.budget_id.trim() : null;
	expectSave(budgetId, "Active plans require a shared budgetId", "run_plan_budget_conflict");
	expectSave(
		active.every((other) => record(other.data).budget_id === budgetId),
		"Active plans must share the same budgetId",
		"run_plan_budget_conflict",
	);
	expectSave(
		self.multi_plan === true || active.some((other) => record(other.data).multi_plan === true),
		"Multiple active plans require explicit multiPlan authorization",
		"run_plan_multi_plan_unauthorized",
	);
	const digest = self.budget_digest;
	expectSave(
		typeof digest === "string" && digest.length > 0,
		"Shared budget digest is missing",
		"run_plan_budget_conflict",
	);
	expectSave(
		active.every((other) => record(other.data).budget_digest === digest),
		"Shared multiPlan active runs must use an identical budget",
		"run_plan_budget_conflict",
	);
}
