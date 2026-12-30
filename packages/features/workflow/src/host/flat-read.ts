import { listArchive, showArchivePackage, verifyArchive } from "../engine/archive/index.ts";
import { type ClockPort, WorkflowOperationError, type WorkflowResult } from "../engine/contracts/ports.ts";
import { NODE_ID_PATTERN, RESULT_ID_PATTERN } from "../engine/contracts/state.ts";
import {
	type FormalDiscussionDocument,
	listFormalDiscussions,
	parseFormalDiscussion,
	resolveFormalDiscussionRef,
} from "../engine/discussions/formal.ts";
import { existsSync, lstatSync, readdirSync, readFileSync } from "../engine/files.ts";
import { previewInspect } from "../engine/inspect/index.ts";
import { findPhaseDirectory } from "../engine/phase/index.ts";
import { inspectMaintain } from "../engine/project-state/index.ts";
import { verifyArchiveManifestEntry } from "../engine/records/view.ts";
import { okRead } from "../engine/result.ts";
import { previewResume } from "../engine/resume/index.ts";
import { parseSaveWorkReceipts } from "../engine/save-work/index.ts";
import { loadStateOrThrow } from "../engine/state/owner.ts";
import { resolvePathInsideRoot, resolveStoragePaths } from "../engine/storage/index.ts";
import type { ResolvedWorkflowConfig } from "./config.ts";
import { buildWorkflowAnchor } from "./context.ts";
import { isPlainObject } from "./contract.ts";
import { isDay, searchTerm, sinceDay } from "./record-query.ts";

type Fields = Record<string, unknown>;
export const FLAT_READ_FIELDS = {
	snapshot: [],
	phase: ["phase"],
	state: [],
	state_validate: [],
	progress: [],
	next: [],
	anchor: [],
	discussion: ["phase"],
	phase_resolve: ["query"],
	phase_next_decimal: ["phase"],
	phase_refs: ["phase"],
	result_show: ["resultId"],
	result_search: ["term"],
	archive_list: ["packageType"],
	archive_show: ["packageId"],
	archive_verify: ["packageId", "deep"],
	conventions: [],
	deficiency_report: ["since"],
	formal_discussions: ["phase"],
	formal_plans: ["phase"],
	resolve_record: ["query"],
	save_work_records: [],
	save_work_snapshot: [],
} as const;
export function invalid(message: string): never {
	throw new WorkflowOperationError("INVALID_INPUT", message);
}
export function checkFields(input: Fields, allowed: readonly string[]) {
	for (const key of Object.keys(input))
		if (key !== "op" && !allowed.includes(key)) invalid(`Unexpected field ${key} for ${input.op}`);
}
export function field(input: Fields, key: string) {
	const value = input[key];
	if (typeof value !== "string" || !value.trim() || value.length > 1024 || /[\u0000-\u001f\u007f]/.test(value))
		invalid(`${key} must be a non-empty single line`);
	return value.trim();
}
export function phaseId(value: string) {
	const id = value.replace(/^(\d)(?=\.|$)/, "0$1");
	if (!NODE_ID_PATTERN.test(id)) invalid("Expected a phase number");
	return id;
}

// The public flat API is a view of the same validated state, never an independent store.

function readProjectText(projectRoot: string, relativePath: string): string {
	const resolved = resolvePathInsideRoot(projectRoot, relativePath, { allowMissing: true });
	if (!existsSync(resolved.absolutePath)) return "";
	const info = lstatSync(resolved.absolutePath);
	if (info.isSymbolicLink() || !info.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", `document must be a regular file: ${relativePath}`);
	}
	return readFileSync(resolved.absolutePath, "utf8");
}

interface FormalPlanSummary {
	readonly type: "plan";
	readonly id: string;
	readonly phaseId: string;
	readonly sequence: number;
	readonly title: string;
	readonly status: string;
	readonly planState: string;
	readonly path: string;
}

function listFormalPlans(projectRoot: string, phaseId: string): { documents: FormalPlanSummary[]; warnings: string[] } {
	const warnings: string[] = [];
	const found = findPhaseDirectory(resolveStoragePaths(projectRoot), phaseId);
	if (!found) return { documents: [], warnings };
	const documents: FormalPlanSummary[] = [];
	for (const name of readdirSync(found.absolutePath).sort()) {
		const match = /^(\d{2}(?:\.\d+)?)-(\d{2})-PLAN\.md$/.exec(name);
		if (!match || match[1] !== phaseId) continue;
		const path = `${found.relativePath}/${name}`;
		const content = readProjectText(projectRoot, path);
		const title = /^#\s+(.+)$/m.exec(content)?.[1]?.trim() || `${match[1]}-${match[2]} PLAN`;
		documents.push({
			type: "plan",
			id: `${match[1]}-${match[2]}`,
			phaseId: match[1]!,
			sequence: Number(match[2]),
			title,
			status: "saved",
			planState: "unknown",
			path,
		});
	}
	documents.sort((a, b) => a.sequence - b.sequence);
	return { documents, warnings };
}

function formalCandidate(doc: FormalDiscussionDocument) {
	return {
		type: "discuss" as const,
		id: doc.id,
		phaseId: doc.phaseId,
		sequence: doc.sequence,
		title: doc.title,
		status: doc.status,
		summary: doc.summary,
		path: doc.path,
	};
}

export function flatRead(input: Fields, config: ResolvedWorkflowConfig, clock: ClockPort): WorkflowResult<unknown> {
	const op = input.op;
	if (op === "resume") checkFields(input, ["phase"]);
	else if (typeof op === "string" && Object.hasOwn(FLAT_READ_FIELDS, op))
		checkFields(input, FLAT_READ_FIELDS[op as keyof typeof FLAT_READ_FIELDS]);
	else invalid("Unknown workflow query");
	const projectRoot = config.projectRoot;
	if (!projectRoot) invalid("Configured project required");
	const paths = resolveStoragePaths(projectRoot);
	switch (op) {
		case "phase":
		case "discussion":
			return previewInspect({ projectRoot, target: op, phaseId: phaseId(field(input, "phase")) }, { clock });
		case "state":
			return previewInspect({ projectRoot, target: "state" }, { clock });
		case "conventions":
			return inspectMaintain({ projectRoot, target: "conventions", payload: {} });
		case "deficiency_report": {
			const since = sinceDay(input.since);
			const report = inspectMaintain({ projectRoot, target: "deficiencies", payload: {} });
			if (!report.ok || !since) return report;
			if (!isPlainObject(report.data) || !Array.isArray(report.data.entries))
				throw new WorkflowOperationError("STATE_CORRUPT", "Invalid deficiency ledger");
			const entries = report.data.entries.filter((entry) => {
				const timestamp = isPlainObject(entry) && typeof entry.createdAt === "string" ? entry.createdAt : "";
				const day = timestamp.slice(0, 10);
				if (
					!isDay(day) ||
					(timestamp !== day && (!timestamp.startsWith(`${day}T`) || !Number.isFinite(Date.parse(timestamp))))
				)
					throw new WorkflowOperationError("STATE_CORRUPT", "Missing or invalid deficiency date");
				return day >= since;
			});
			return okRead({ ...report.data, entries, total: entries.length, since }, report.warnings);
		}
		case "result_show":
		case "result_search": {
			const id = op === "result_show" && input.resultId !== undefined ? field(input, "resultId") : undefined;
			if (id !== undefined && !RESULT_ID_PATTERN.test(id)) invalid("Invalid resultId");
			const result = previewInspect(
				{
					projectRoot,
					target: "records",
					recordKind: "result",
					...(op === "result_search"
						? { query: searchTerm(input.term) }
						: id !== undefined
							? { recordId: id }
							: {}),
				},
				{ clock },
			);
			if (result.ok && id !== undefined && isPlainObject(result.data) && result.data.total === 0)
				throw new WorkflowOperationError("NOT_FOUND", "No matching result");
			return result;
		}
		case "archive_show":
			return showArchivePackage(paths, field(input, "packageId"));
		case "archive_verify":
			if (input.deep !== undefined && typeof input.deep !== "boolean") invalid("deep must be boolean");
			return verifyArchive(paths, field(input, "packageId"));
		case "archive_list": {
			const type = input.packageType;
			if (type !== undefined && (typeof type !== "string" || !["phase", "records", "history"].includes(type)))
				invalid("Expected archive package type phase, records or history");
			const list = listArchive(paths);
			if (!list.ok || type === undefined) return list;
			const packages = (list.data.packages ?? []).filter((p) => p.type === type);
			return okRead({ packages, truncated: list.data.truncated }, list.data.warnings);
		}
		case "resume":
		case "anchor":
		case "next": {
			const res = previewResume(
				{ projectRoot, ...(op === "resume" ? { phaseId: phaseId(field(input, "phase")) } : {}) },
				{ clock },
			);
			if (!res.ok || op === "resume") return res;
			return op === "anchor"
				? buildWorkflowAnchor(res.data)
				: okRead({ ...res.data.nextAction, focus: res.data.focus, blockers: res.data.blockers }, res.warnings);
		}
	}
	const { state, stateHash } = loadStateOrThrow(paths);
	const phases = state.workflow.nodes;
	switch (op) {
		case "snapshot":
			return okRead({ project: state.project, focus: state.focus, phases, stateHash });
		case "state_validate":
			return okRead({ valid: true, schemaVersion: state.schemaVersion, stateHash });
		case "progress": {
			const counts: Record<string, number> = {};
			for (const phase of phases) counts[phase.status] = (counts[phase.status] ?? 0) + 1;
			return okRead({
				total: phases.length,
				counts,
				focus: state.focus,
				phases: phases.map(({ id, title, status, keyInfo }) => ({
					id,
					title,
					status,
					planState: keyInfo.planState,
				})),
			});
		}
		case "phase_resolve":
		case "phase_refs":
		case "phase_next_decimal": {
			const id = phaseId(field(input, op === "phase_resolve" ? "query" : "phase"));
			const phase = phases.find((p) => p.id === id);
			if (!phase) throw new WorkflowOperationError("NOT_FOUND", `Phase not found: ${id}`);
			if (op === "phase_resolve")
				return okRead({ phase: id, phaseId: id, title: phase.title, status: phase.status });
			if (op === "phase_refs")
				return okRead({
					phase: id,
					artifacts: phase.artifacts,
					evidenceRefs: phase.evidenceRefs,
					results: phase.results,
					edges: state.workflow.edges.filter((e) => e.from === id || e.to === id),
				});
			if (id.includes(".")) invalid("Expected a parent phase");
			const suffix = phases.filter((p) => p.id.startsWith(`${id}.`)).map((p) => Number(p.id.slice(id.length + 1)));
			const next = Math.max(0, ...suffix) + 1;
			if (!Number.isSafeInteger(next)) invalid("Phase suffix exceeds the supported range");
			return okRead({ phase: id, next: `${id}.${next}` });
		}
		case "formal_discussions": {
			const id = phaseId(field(input, "phase"));
			if (!phases.some((p) => p.id === id)) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${id}`);
			const listed = listFormalDiscussions(projectRoot, id);
			return okRead(
				{
					phase: id,
					documents: listed.documents.map((doc) => ({
						type: "discuss",
						id: doc.id,
						phaseId: doc.phaseId,
						sequence: doc.sequence,
						title: doc.title,
						status: doc.status,
						summary: doc.summary,
						updatedAt: doc.updatedAt,
						entries: doc.entries.length,
						refs: doc.refs,
						path: doc.path,
					})),
				},
				listed.warnings,
			);
		}
		case "formal_plans": {
			const id = phaseId(field(input, "phase"));
			const node = phases.find((p) => p.id === id);
			if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${id}`);
			const listed = listFormalPlans(projectRoot, id);
			const documents = listed.documents.map((doc) => ({
				...doc,
				status: node.keyInfo.currentPlan === doc.id ? node.status : "historical",
				planState: node.keyInfo.currentPlan === doc.id ? node.keyInfo.planState : "none",
			}));
			return okRead({ phase: id, documents }, listed.warnings);
		}
		case "resolve_record": {
			const raw = field(input, "query");
			let requestedType: "discuss" | "plan" | undefined;
			let refText = raw;
			const typed = /^(discuss|discussion|plan)\s+(.+)$/i.exec(raw);
			if (typed) {
				requestedType = typed[1]!.toLowerCase() === "plan" ? "plan" : "discuss";
				refText = typed[2]!.trim();
			}
			const ref = resolveFormalDiscussionRef(refText);
			if (!ref) invalid("query must be a record id like 02-01, Discuss 02-01 or Plan 02-01");
			const discussions = listFormalDiscussions(projectRoot, ref.phaseId);
			const plans = listFormalPlans(projectRoot, ref.phaseId);
			const node = phases.find((p) => p.id === ref.phaseId);
			const archived = [];
			if (node?.status === "archived") {
				const list = listArchive(paths);
				if (!list.ok) return list;
				for (const item of list.data.packages ?? []) {
					if (item.type !== "phase" || item.phase !== ref.phaseId || item.restoredAt) continue;
					const pkg = showArchivePackage(paths, item.packageId);
					if (!pkg.ok) return pkg;
					if (item.manifestSha256 !== pkg.data.manifestSha256)
						throw new WorkflowOperationError("CONFLICT", "Archive manifest changed");
					for (const file of pkg.data.manifest.files) {
						const kind = file.path.endsWith("/" + ref.id + "-DISCUSS.md")
							? "discuss"
							: file.path.endsWith("/" + ref.id + "-PLAN.md")
								? "plan"
								: undefined;
						if (
							!kind ||
							(requestedType && requestedType !== kind) ||
							!/^phases\/[^/]+\/[^/]+$/.test(file.path) ||
							file.packagePath !== "files/" + file.path
						)
							continue;
						const path = pkg.data.packageDir + "/" + file.packagePath;
						const content = readProjectText(projectRoot, path);
						const check = verifyArchiveManifestEntry(paths, path, content);
						if (!check.ok) throw new WorkflowOperationError("CONFLICT", check.detail);
						const source = { path, archived: true, packageId: item.packageId, originalPath: file.path };
						if (kind === "discuss") {
							const parsed = parseFormalDiscussion(content, { path: file.path });
							if (!parsed.ok) throw new WorkflowOperationError("STATE_CORRUPT", "Invalid archived discussion");
							archived.push({ ...formalCandidate(parsed.document), ...source });
						} else archived.push({ type: kind, id: ref.id, phaseId: ref.phaseId, status: "archived", ...source });
					}
				}
			}
			const candidates = [
				...archived,
				...discussions.documents.filter((doc) => doc.sequence === ref.sequence).map(formalCandidate),
				...plans.documents
					.filter((doc) => doc.sequence === ref.sequence)
					.map((doc) => ({
						...doc,
						status: node?.keyInfo.currentPlan === doc.id ? node.status : "historical",
						planState: node?.keyInfo.currentPlan === doc.id ? node.keyInfo.planState : "none",
					})),
			].filter((candidate) => requestedType === undefined || candidate.type === requestedType);
			if (candidates.length === 0) {
				throw new WorkflowOperationError(
					"NOT_FOUND",
					`No formal record ${requestedType ? `${requestedType} ` : ""}${ref.id} exists in phase ${ref.phaseId}`,
				);
			}
			const ambiguous = candidates.length > 1;
			return okRead({
				query: raw,
				ref: ref.id,
				ambiguous,
				candidates,
				resolved: ambiguous ? null : candidates[0],
				...(ambiguous
					? {
							question: `${ref.id} 同时对应 Discuss 与 Plan，请指明要读取哪一类（Discuss ${ref.id} 或 Plan ${ref.id}）。`,
						}
					: {}),
			});
		}
		case "save_work_records": {
			const context = readProjectText(projectRoot, "CONTEXT.md");
			const parsed = parseSaveWorkReceipts(context);
			const latest = Object.values(parsed.latest).sort((a, b) => a.at.localeCompare(b.at));
			return okRead(
				{
					schema: "pg-save-work-1",
					lastSavedAt: latest.length > 0 ? latest[latest.length - 1]!.at : null,
					latest,
					receipts: parsed.receipts,
					history: parsed.history,
					count: parsed.receipts.length,
				},
				parsed.errors,
			);
		}
		default:
			return invalid("Unsupported workflow query");
	}
}
