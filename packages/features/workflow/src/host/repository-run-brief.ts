import { dirname, join } from "node:path";
import { existsSync, lstatSync, readdirSync } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { canonicalJson, inputDigest, validateNoForbiddenKeys } from "./contract.ts";
import { expectSave, SavePlanError } from "./repository-content-plan.ts";
import { document, objectFile, type Row, record } from "./repository-plan.ts";
import { projectBrief, renderBrief } from "./repository-run-projection.ts";
import { compareRun, resolveRun, runKey, safeRunPath } from "./repository-run-source.ts";

const common = {
	purpose: { type: "string", enum: ["evidence", "blind", "audit", "execute"] },
	role: { type: "string", enum: ["worker", "thinker", "reviewer"] },
	taskMode: { type: "string", enum: ["artifact", "evidence"] },
};
const line = { type: "string", maxLength: 600 };
export const briefFields = {
	...common,
	criterion: line,
	ttl: { type: "integer", minimum: 30, maximum: 86400 },
	dispatchMode: { type: "string", enum: ["fresh", "fork", "continue"] },
	reusedExisting: { type: "boolean" },
	agentId: line,
	dispatchReason: line,
	constraintBasis: line,
	reviewMode: { type: "string", enum: ["new", "self", "reuse"] },
	milestoneRisk: { type: "string", enum: ["high", "low"] },
	isolationLevel: line,
};
export const verifyBriefFields = {
	...common,
	briefId: { type: "string", pattern: "^b-[0-9a-f]{23}$" },
	templateVersion: line,
	promptText: { type: "string", maxLength: 1048576 },
	promptFile: line,
	finalClose: { type: "boolean" },
};
type Allow = (dir: string) => boolean;
function check(value: unknown, code = "brief_usage"): asserts value {
	expectSave(value, "Invalid, stale or unavailable run-plan brief", code);
}
function option(value: unknown, fallback: string | null = null) {
	if (value === undefined) return fallback;
	check(
		typeof value === "string" &&
			value.trim() &&
			value.length <= 600 &&
			!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value),
	);
	return value.trim();
}
function policy(src: ReturnType<typeof resolveRun>, input: Row) {
	check(
		Object.keys(input).every((k) => ["op", "plan", ...Object.keys(briefFields)].includes(k)) &&
			validateNoForbiddenKeys(input).ok,
	);
	const purpose = option(input.purpose);
	check(purpose && common.purpose.enum.includes(purpose));
	const roles =
		purpose === "evidence" ? common.role.enum : purpose === "execute" ? ["thinker", "worker"] : ["reviewer"];
	const role = option(input.role, roles[0]),
		task_mode = purpose === "evidence" ? "evidence" : "artifact";
	check(role && roles.includes(role), "brief_purpose_role_mismatch");
	check(option(input.taskMode, task_mode) === task_mode, "brief_task_mode_mismatch");
	const isolation_level =
		purpose === "evidence"
			? "read_only"
			: purpose === "execute"
				? "standard"
				: purpose === "audit"
					? "fresh_context"
					: "blind_projection_only";
	check(option(input.isolationLevel, isolation_level) === isolation_level);
	const { kind } = src.specialist;
	check(
		(kind !== "none" || purpose === "evidence") && (purpose !== "blind" || kind === "derivation" || kind === "mixed"),
		"brief_kind_forbidden",
	);
	const criterion = option(input.criterion)?.toUpperCase() ?? null;
	check(kind !== "mixed" || criterion, "brief_criterion_required");
	check(!criterion || src.planSection.criteria.some((c) => c.id === criterion), "brief_criterion_undeclared");
	const ttl_seconds = input.ttl === undefined ? 3600 : input.ttl;
	check(
		typeof ttl_seconds === "number" && Number.isInteger(ttl_seconds) && ttl_seconds >= 30 && ttl_seconds <= 86400,
		"brief_ttl_invalid",
	);
	const dispatch_mode = option(input.dispatchMode, "fresh"),
		agent_id = option(input.agentId),
		review_mode = option(input.reviewMode),
		milestone_risk = option(input.milestoneRisk);
	const reused_existing = input.reusedExisting === undefined ? false : input.reusedExisting;
	check(
		dispatch_mode &&
			briefFields.dispatchMode.enum.includes(dispatch_mode) &&
			typeof reused_existing === "boolean" &&
			(!reused_existing || agent_id),
	);
	check(
		(!review_mode || briefFields.reviewMode.enum.includes(review_mode)) &&
			(!milestone_risk || briefFields.milestoneRisk.enum.includes(milestone_risk)),
	);
	return {
		purpose,
		role,
		task_mode,
		criterion,
		ttl_seconds,
		dispatch_mode,
		reused_existing,
		agent_id,
		dispatch_reason: option(input.dispatchReason),
		constraint_basis: option(input.constraintBasis),
		review_mode,
		milestone_risk,
		isolation_level,
	};
}
function build(base: string, input: Row, issued_at: string, allow: Allow) {
	const src = resolveRun(base, runKey(input.plan), allow);
	check(compareRun(src).gate === "ready", "brief_run_state_required");
	const data = record(src.data);
	check(record(data.cursor).state !== "paused", "brief_run_paused");
	check(
		!Array.isArray(data.dispatches) ||
			!data.dispatches.some((r) => record(r).state === "unknown" && record(r).stale !== true),
		"brief_unknown_dispatch",
	);
	const p = policy(src, input),
		plan_key = src.key,
		phase = src.phase;
	const { purpose, role, task_mode, criterion, ttl_seconds } = p;
	const projected = projectBrief(base, src, purpose, allow);
	const { prompt, submission } = renderBrief({ ...p, plan_key }, projected);
	const projection_hash = sha256Hex(canonicalJson(projected.projection)),
		source_refs_digest = projected.digest,
		prompt_sha256 = sha256Hex(prompt);
	const seed = {
		plan_key,
		purpose,
		role,
		task_mode,
		criterion,
		template_version: "brief-v1",
		prompt_sha256,
		projection_hash,
		source_refs_digest,
		issued_at,
		ttl_seconds,
	};
	const brief_id = `b-${sha256Hex(canonicalJson(seed)).slice(0, 23)}`;
	const file = `.physgo-briefs/${brief_id}.json`;
	const expiry = Date.parse(issued_at) + ttl_seconds * 1000;
	check(Number.isFinite(expiry) && expiry > Date.now() && Date.parse(issued_at) <= Date.now() + 1000, "brief_expired");
	const tz = /([+-])(\d\d):(\d\d)$/.exec(issued_at);
	check(tz);
	const offset = (tz[1] === "-" ? -1 : 1) * (Number(tz[2]) * 60 + Number(tz[3]));
	const expires_at = new Date(expiry + offset * 60000).toISOString().slice(0, 19) + tz[0];
	const specialist_items = src.specialist.items.map(({ approval_errors: _, ...item }) => item);
	const state_baseline = {
		plan_key,
		phase,
		plan_file: `PhysGo/${src.planFile}`,
		plan_sha256: src.planSha256,
		plan_section_sha256: src.planSectionSha256,
		specialist_kind: src.specialist.kind,
		specialist_items,
		criterion,
		source_refs_digest,
		approved: true,
	};
	const approval_summary = {
		required: src.specialist.kind !== "none",
		approved: true,
		items: specialist_items.map((i) => ({ kind: i.kind, path: i.path, approved: i.approved, ...i.approval })),
	};
	const fields = {
		schema_version: 1,
		protocol_version: 1,
		...seed,
		...p,
		brief_id,
		phase,
		expires_at,
		prompt_bytes: Buffer.byteLength(prompt),
		omitted: projected.omitted,
		warnings: projected.warnings,
		leak_risk: projected.leak,
	};
	const body = { ...fields, source_refs_redacted: projected.refs, state_baseline, approval_summary };
	const after = `${canonicalJson({ ...body, record_sha256: sha256Hex(canonicalJson(body)) })}\n`;
	const result = {
		...fields,
		ok: true,
		source_refs: projected.refs,
		prompt_text: prompt,
		submission_text: submission,
		expected_prompt_sha256: prompt_sha256,
		expected_submitted_sha256: sha256Hex(submission),
	};
	const digest = inputDigest({ hash: src.hash, state: src.state, report: src.report, after, submission, input });
	const dir = join(base, ".physgo-briefs");
	check(!existsSync(dir) || allow(dir), "brief_path_unsafe");
	return { result, digest, file, after, stateHash: src.stateHash };
}
export function previewBrief(base: string, input: Row, timestamp: string, allow: Allow) {
	const { result, digest, file, after, stateHash } = build(base, input, timestamp, allow);
	check(!existsSync(join(base, file)), "brief_id_collision");
	const lines = [
		`PhysGo/${file}`,
		`Expires ${result.expires_at}`,
		result.submission_text,
		"Issue the brief only. Dispatch requires separate authorization.",
	];
	check(Buffer.byteLength(lines.join("\n")) <= 59000 && Buffer.byteLength(after) < 60000);
	function recheck(written: number) {
		try {
			return (
				build(base, input, timestamp, allow).digest === digest &&
				(written ? document(base, file, true) === after : !existsSync(join(base, file)))
			);
		} catch {
			return false;
		}
	}
	return {
		title: "Issue this run-plan brief?",
		lines,
		digest,
		file,
		stateHash,
		edits: [{ file, before: null, after }],
		recheck,
		result,
		arm: undefined,
	};
}
export function loadBrief(base: string, briefId: unknown, allow: Allow) {
	check(typeof briefId === "string" && /^b-[0-9a-f]{23}$/.test(briefId), "brief_usage");
	const file = `.physgo-briefs/${briefId}.json`;
	check(allow(base), "brief_path_unsafe");
	check(existsSync(join(base, ".physgo-briefs")), "brief_record_not_found");
	check(allow(dirname(join(base, file))), "brief_path_unsafe");
	const row = objectFile(base, file);
	check(row !== undefined, "brief_record_not_found");
	check(row && row.brief_id === briefId && typeof row.issued_at === "string", "brief_record_corrupt");
	const fields: Row = { op: "run_plan_brief", plan: row.plan_key, ttl: row.ttl_seconds };
	for (const key of Object.keys(briefFields)) {
		const v = row[key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)];
		if (v != null) fields[key] = v;
	}
	const out = build(base, fields, row.issued_at, allow);
	check(canonicalJson(row) === out.after.trim(), "brief_baseline_drift");
	return out.result;
}
export function verifyBrief(base: string, input: Row, allow?: Allow) {
	check(
		input.op === "verify_brief" &&
			Object.keys(input).every((k) => k === "op" || Object.hasOwn(verifyBriefFields, k)) &&
			validateNoForbiddenKeys(input).ok,
	);
	let r: ReturnType<typeof loadBrief>;
	try {
		r = loadBrief(base, input.briefId, allow ?? (() => true));
	} catch (error) {
		if (error instanceof SavePlanError && error.reason === "brief_record_not_found") {
			return {
				ok: false,
				error_code: "brief_record_not_found",
				error: "brief 记录不存在: " + input.briefId,
			};
		}
		throw error;
	}
	check(
		input.purpose === r.purpose &&
			input.role === r.role &&
			input.taskMode === r.task_mode &&
			input.templateVersion === r.template_version,
		"brief_conflict",
	);
	check(input.finalClose === undefined || typeof input.finalClose === "boolean");
	if (r.review_mode === "self" || r.review_mode === "reuse")
		check(
			!input.finalClose && r.milestone_risk === "low" && r.dispatch_reason && r.constraint_basis,
			"brief_review_mode_forbidden",
		);
	let text = input.promptText;
	if (input.promptFile !== undefined) {
		const rel = option(input.promptFile);
		check(
			text === undefined &&
				allow &&
				rel &&
				safeRunPath(rel) &&
				rel.split("/").every((n) => /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,120}$/u.test(n)) &&
				/\.(?:txt|md)$/i.test(rel),
			"brief_path_unsafe",
		);
		const file = join(dirname(base), rel);
		check(allow(dirname(file)), "brief_path_unsafe");
		text = document(file, "", true);
	}
	check(
		typeof text === "string" && Buffer.byteLength(text) <= 1048576 && text === r.submission_text,
		"brief_prompt_hash_mismatch",
	);
	const {
		schema_version,
		protocol_version,
		brief_id,
		expected_prompt_sha256,
		expected_submitted_sha256,
		prompt_sha256,
		role,
		task_mode,
		template_version,
		purpose,
		dispatch_mode,
	} = r;
	return {
		schema_version,
		protocol_version,
		ok: true,
		brief_id,
		expected_prompt_sha256,
		expected_submitted_sha256,
		submitted_prompt_sha256: sha256Hex(text),
		submitted_prompt_bytes: Buffer.byteLength(text),
		prompt_sha256,
		role,
		task_mode,
		template_version,
		purpose,
		dispatch_mode,
		delivery_state: "submitted",
		error_code: null,
	};
}

// Lifecycle queries describe the metadata as originally issued. They are
// independent of current plan drift and confer no authorization to run anything.
export function readBriefStatus(base: string, input: Row, allow?: Allow): Row {
	const dir = join(base, ".physgo-briefs");
	const list = input.op === "brief_list";
	check(
		(list || input.op === "brief_status") &&
			Object.keys(input).every((k) => k === "op" || k === (list ? "includeExpired" : "briefId")),
	);
	check(input.includeExpired === undefined || typeof input.includeExpired === "boolean");
	if (!existsSync(dir) && list) return { ok: true, count: 0, briefs: [] };
	check(!allow || allow(dir), "brief_path_unsafe");
	let remaining = 16 * 1024 * 1024;
	const keys = [
		"plan",
		"purpose",
		"role",
		"task_mode",
		"template_version",
		"criterion",
		"expires_at",
		"review_mode",
		"milestone_risk",
	];
	if (!list)
		keys.push("dispatch_mode", "created_at", "consumed", "consumed_at", "expected_submitted_sha256", "brief_sha256");
	function describe(brief_id: unknown) {
		check(typeof brief_id === "string" && /^b-[a-zA-Z0-9_-]{6,62}$/.test(brief_id), "brief_usage");
		const file = `${brief_id}.json`;
		check(existsSync(join(dir, file)), "brief_record_not_found");
		const st = lstatSync(join(dir, file));
		remaining -= st.size;
		check(st.size <= 262144 && remaining >= 0, "brief_record_corrupt");
		const row = objectFile(dir, file);
		check(
			row &&
				row.schema_version === 1 &&
				row.protocol_version === 1 &&
				row.brief_id === brief_id &&
				typeof row.issued_at === "string" &&
				typeof row.expires_at === "string" &&
				Number.isFinite(Date.parse(row.issued_at)) &&
				Number.isFinite(Date.parse(row.expires_at)),
			"brief_record_corrupt",
		);
		const { record_sha256, ...body } = row;
		check(sha256Hex(canonicalJson(body)) === record_sha256, "brief_record_hash_mismatch");
		const fields: Row = {};
		for (const k of keys) {
			if (!Object.hasOwn(row, k)) continue;
			const value = row[k];
			check(
				value === null ||
					typeof value === "boolean" ||
					(typeof value === "string" && value.length < 256 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)),
				"brief_record_corrupt",
			);
			fields[k] = value;
		}
		return { brief_id, state: Date.parse(row.expires_at) <= Date.now() ? "expired" : "active", ...fields };
	}
	if (!list) return { ok: true, ...describe(input.briefId) };
	const names = readdirSync(dir);
	check(names.length <= 2048, "brief_list_failed");
	const briefs: Row[] = [];
	for (const name of names.sort()) {
		if (!/^b-[a-zA-Z0-9_-]{6,62}\.json$/.test(name)) continue;
		const id = name.slice(0, -5);
		try {
			const item = describe(id);
			if (item.state === "active" || input.includeExpired) briefs.push(item);
		} catch (error) {
			check(remaining >= 0, "brief_list_failed");
			briefs.push({
				brief_id: id,
				state: "corrupt",
				error_code: error instanceof SavePlanError ? error.reason : "brief_record_corrupt",
			});
		}
		if (briefs.length === 50) break;
	}
	return { ok: true, count: briefs.length, briefs };
}
