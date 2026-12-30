// One gated writer for existing-format projects. All operations share the original POSIX lock,
// immutable preview, per-call authorization, backup and readback.

import { randomUUID } from "node:crypto";
import { fstatSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FeatureContext } from "@physgo/contracts";
import { applySchema } from "../../reference/adapter.ts";
import { WorkflowOperationError } from "../engine/contracts/ports.ts";
import {
	closeSync,
	currentWrite,
	existsSync,
	lstatSync,
	openSync,
	readdirSync,
	unlinkSync,
	withReadRoots,
	withWriteAccess,
} from "../engine/files.ts";
import { applyProfileAction, previewProfileAction } from "../engine/profile/index.ts";
import { ensurePrivateDir, sha256Hex, writeFileAtomic } from "../engine/storage/index.ts";
import { inputDigest, isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { type createOwnerSession, ownerWrites, previewOwner } from "./owner-exec.ts";
import { createCloseLog, type OwnedLog, ownLogEntry } from "./repository-close-log.ts";
import { previewCompanion, repositoryPolicy } from "./repository-companion.ts";
import { append, localTimestamp, previewContent, previewDeficiency } from "./repository-content.ts";
import {
	normalizeContent,
	reviewFields,
	reviewStatus,
	SavePlanError,
	savePlanSchema,
} from "./repository-content-plan.ts";
import { DeficiencyError, deficiencyFields, deficiencySource, deficiencyStatus } from "./repository-deficiency.ts";
import { discussionChange, discussionFields, discussionOps, previewDiscussion } from "./repository-discussion.ts";
import type { RepositoryDispatch } from "./repository-dispatch.ts";
import { judgmentOps, previewJudgment } from "./repository-judgment.ts";
import { previewRepositoryMemory } from "./repository-memory.ts";
import { pendingOwner, previewRecovery } from "./repository-pending.ts";
import { phaseWriteFields, phaseWriteOps, previewPhaseWrite } from "./repository-phase-write.ts";
import {
	document,
	documentHash,
	objectFile,
	phaseDirectories,
	phaseDocuments,
	projectTitle,
	record,
} from "./repository-plan.ts";
import { previewRecordWrite, recordWriteFields, recordWriteOps } from "./repository-record-write.ts";
import { previewRunPlan, runPlanFields, runPlanOps } from "./repository-run.ts";
import { planChange, previewPlan } from "./repository-sync.ts";
import { normalizePhaseNumber } from "./repository-views.ts";
import { repositoryGuidance } from "./tool-guidance.ts";

export interface RepositoryWriter {
	readonly lock: (fd: number) => boolean;
	readonly identity: string;
	readonly budget?: () => unknown;
	readonly runDispatch?: RepositoryDispatch;
}
function identity(base: string) {
	const dir = lstatSync(base);
	if (!dir.isDirectory()) throw new Error("Invalid directory");
	return [dir.dev, dir.ino].join("/");
}
function eligible(base: string, log?: OwnedLog) {
	const state = objectFile(base, "state.json");
	if (
		!state ||
		state._version !== 1 ||
		!isPlainObject(state.project_reference) ||
		(state.project_reference.project_name == null
			? !projectTitle(document(base, "PROJECT.md"))
			: typeof state.project_reference.project_name !== "string") ||
		!isPlainObject(state.position) ||
		state.mirror_sync_pending ||
		!Array.isArray(state.intermediate_results) ||
		!Array.isArray(state.open_questions) ||
		!Array.isArray(state.pending_todos) ||
		!Array.isArray(state.decisions) ||
		!isPlainObject(state.convention_lock) ||
		!isPlainObject(state.continuation)
	)
		return false;
	if (!existsSync(join(base, "CONTEXT.md")) || !existsSync(join(base, "phases"))) return false;
	return !readdirSync(base).some(
		(n) =>
			!ownLogEntry(base, n, log) &&
			/^(?:\.physgo-renumber-.*\.json$|state$|.*(?:wal|pending|journal|transaction)(?:[._-]|$))/i.test(n),
	);
}
export function repositoryWriter(workspace: string, lock: RepositoryWriter["lock"]) {
	const writer = currentWriter(workspace, lock);
	if (writer) return writer;
	try {
		return withReadRoots([workspace], () => {
			const owner = pendingOwner(join(workspace, "PhysGo"));
			return owner ? currentWriter(workspace, lock, owner) : undefined;
		});
	} catch {
		return undefined;
	}
}
function currentWriter(
	workspace: string,
	lock: RepositoryWriter["lock"],
	ownedPending?: { archive: string; journal: string; log?: OwnedLog },
): RepositoryWriter | undefined {
	const base = join(workspace, "PhysGo");
	try {
		return withReadRoots([workspace], () =>
			eligible(base, ownedPending?.log) &&
			[".plan-backups", ".discussion-backups", ".save-backups", ".review-backups", ".run-backups"].every(
				(archive) =>
					ownedPending?.archive === archive
						? document(base, `${archive}/pending.json`, true) === ownedPending.journal
						: !existsSync(join(base, archive, "pending.json")),
			) &&
			(process.env.PHYSGO_SELECTED_STATE === join(base, "state.json") ||
				(!existsSync(join(workspace, "state/state.json")) &&
					!existsSync(join(workspace, "project/state/state.json"))))
				? { identity: identity(base), lock }
				: undefined,
		);
	} catch {
		return undefined;
	}
}
function proposal(input: unknown) {
	if (
		!isPlainObject(input) ||
		input.op !== "save" ||
		!isPlainObject(input.payload) ||
		!validateNoForbiddenKeys(input).ok ||
		Object.keys(input).length !== 2 ||
		Object.keys(input.payload).length !== 3
	)
		return;
	const { entry, phaseId, planId } = input.payload;
	if (
		typeof entry !== "string" ||
		!entry.trim() ||
		Buffer.from(entry).toString() !== entry ||
		entry.length > 1000 ||
		/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(entry) ||
		typeof phaseId !== "string" ||
		!/^\d\d(?:\.\d{1,3}){0,4}$/.test(phaseId) ||
		normalizePhaseNumber(phaseId) !== phaseId ||
		typeof planId !== "string" ||
		!planId.startsWith(`${phaseId}-`) ||
		!/^\d\d(?:\.\d{1,3}){0,4}-\d\d$/.test(planId) ||
		planId.endsWith("-00")
	)
		return;
	return { entry: entry.trim(), phaseId, planId };
}

type Change = NonNullable<ReturnType<typeof proposal>>;
function preview(base: string, change: Change, date: string) {
	const { phaseId, planId, entry } = change;
	const phase = phaseDirectories(base).find((p) => p.phaseId === phaseId);
	if (!phase) throw new Error("Phase missing");
	const docs = phaseDocuments(base, phase);
	if (
		!docs.valid ||
		!docs.file ||
		!docs.plans.get(planId)?.content ||
		docs.meta?.schema_version !== 1 ||
		record(docs.status?.phase_acceptance).accepted_by_user === true ||
		docs.meta?.archived ||
		docs.status?.archived ||
		docs.status?.archive ||
		docs.meta?.archive_ref
	)
		throw new Error("Invalid plan");
	const before = document(base, "CONTEXT.md", true);
	const { after, bullet } = append(before, phaseId, planId, entry, date);
	const paths = [
		...["state.json", "STATE.md", "CONTEXT.md", "PROJECT.md"].map((f) => join(base, f)),
		...[".physgo-phase.json", ".physgo-status.json", docs.file].map((f) => join(docs.dir, f)),
	];
	const readHash = (p: string) => documentHash(p, "");
	const inputs = paths.map(readHash);
	const recheck = (written: number) =>
		paths.every((p, i) => readHash(p) === (written && i === 2 ? sha256Hex(after) : inputs[i]));
	const stateHash = inputs[0];
	const digest = inputDigest({ inputs, change, phase, bullet, after });
	return {
		digest,
		stateHash,
		recheck,
		edits: [{ file: "CONTEXT.md", before, after }],
		title: "Save project context entry?",
		lines: [
			`PhysGo/CONTEXT.md · ${phaseId} / ${planId}`,
			bullet,
			"Append this entry only. Keep state, dirty flag and acceptance unchanged. Create a private backup.",
		],
		result: {
			scope: "context_entry",
			phase: phaseId,
			plan: planId,
			file: "PhysGo/CONTEXT.md",
			entry: bullet,
			dirtyCleared: false,
		},
	};
}
// These operations only publish local files after the writer's exact preview decision.
const localEdits = [
	"archive",
	"save",
	"plan",
	"phase_sync_plan",
	...discussionOps,
	...recordWriteOps,
	...phaseWriteOps,
	"deficiency_add",
	"save_content",
	"save_recover",
	...judgmentOps,
];
export function isRepositoryEdit(op: unknown): boolean {
	return typeof op === "string" && localEdits.includes(op);
}

export function registerRepositorySave(
	ctx: FeatureContext,
	workspace: string,
	writer: RepositoryWriter,
	allowRoot: (path: string) => boolean,
	controller: ReturnType<typeof createOwnerSession>,
	agentDir: string,
	readEnabled = true,
	research?: import("@physgo/contracts").ToolRegistration,
	planReads?: Map<string, string>,
) {
	const companionOps = ["project_init", ...(repositoryPolicy(agentDir, workspace).git ? ["git_commit"] : [])];
	const applyOps = [
		...companionOps,
		...(research ? ["manuscript", "connector"] : []),
		...ownerWrites,
		"maintain",
		...localEdits,
		...runPlanOps,
	];
	const base = join(workspace, "PhysGo");
	const sessionId = ctx.session.id;
	const generation = ctx.session.generation;
	ctx.tools.register({
		name: "workflow_apply",
		promptGuidelines: repositoryGuidance(applyOps, readEnabled),
		label: "Project workflow",
		executionMode: "sequential",
		promptSnippet: "Apply a reviewed research project change with explicit approval.",
		description:
			"Use save_recover alone only for reviewed pendingSave recovery. Use save_content with top-level savePlan for a reviewed save after save_plan. Use run_plan_init with plan after the run_plan gate and run_plan_update with plan and runPlanPatch to record approved progress. A dispatch reservation alone never proves completion. Register symptom, expected, actual and evidence via deficiency_add (source defaults to user) or savePlan.deficiencies (save-work, no source field). Omit phase and plan for project-wide items. For result_add use id and description, with optional phase, equation, units, validity and verified. result_persist marks an existing id verified only after user review. convention_set accepts a single key and value. Use contract_validate before contract_set with path and optional contractMode draft or final. The entire project contract is replaced after review. For phase_add or phase_insert use description, phaseType, optional subtypes and after (insert only). phase_set_type uses phase, phaseType and optional subtypes before execution. For a declared phase: save one context entry, write the complete phase PLAN with hash synchronization, or synchronize existing PLAN status only. For discussions use flat phase and discussionType/status/summary (add), discussionId/reason (supersede), discussionId/summary (pointer), or date/path (raw copy). Use assessment_write with phase, plan and a project-relative JSON path or content_review_record with phase, plan, status and reviewer. Freeze review evidence via content_review_snapshot (phase, plan, summaryTitle, summaryMd, optional entry and include). For close-grade review supply the same summary and entry plus snapshotId or the entire scope. To request user acceptance, use save_content.close after frozen review. phase_acceptance requires phase, accepted and approvalQuote, and a separate user decision. No automatic approval. project_init creates a new relative directory with name and mode. Local Git is required. git_commit is local only, with explicit files and message, if available.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["op"],
			properties: {
				...applySchema.properties,
				op: {
					type: "string",
					enum: applyOps,
				},
				phase: { type: "string", description: "Phase number for phase_sync_plan and discussion operations." },
				...discussionFields,
				...deficiencyFields,
				...recordWriteFields,
				mode: {
					type: "string",
					enum: [...recordWriteFields.mode.enum, "standard", "free"],
					description: "project_init uses standard or free. contract_set uses draft or final.",
				},
				...phaseWriteFields,
				...runPlanFields,
				source: deficiencySource,
				...reviewFields,
				accepted: { type: "boolean" },
				approvalQuote: { type: "string", maxLength: 2000 },
				include: { type: "array", maxItems: 100, items: { type: "string" } },
				plan: { type: "string" },
				status: {
					type: "string",
					enum: [...new Set([...discussionFields.status.enum, ...reviewStatus.enum, ...deficiencyStatus.enum])],
				},
				path: {
					type: "string",
					description:
						"Project-relative JSON for assessment_write or contract_set, or authorized text for discussion_raw.",
				},
				savePlan: savePlanSchema,
				payload: {
					type: "object",
					description:
						"plan: {phaseId,content} or after inspect plan {phaseId,planId,before,after} for one unique passage. archive records with memory or restore memory package per /wf-save-work --maintain. maintain profile_*: {action,...}; legacy save payload is passed through to the owner planner.",
				},
			},
		},

		async execute(call, input) {
			if (research && isPlainObject(input) && (input.op === "manuscript" || input.op === "connector"))
				return research.execute(call, input);
			const response = (code: string, details: unknown) => ({
				isError: code !== "OK",
				details,
				content: [{ type: "text" as const, text: JSON.stringify(details) }],
			});
			if (
				isPlainObject(input) &&
				input.op === "maintain" &&
				isPlainObject(input.payload) &&
				typeof input.payload.action === "string" &&
				input.payload.action.startsWith("profile_")
			) {
				const payload = input.payload as Record<string, unknown>;
				const action = payload.action as string;
				const previewNow = new Date().toISOString();
				const previewClock = { now: () => previewNow };
				const profileActive = () =>
					!call.signal?.aborted &&
					call.cwd === workspace &&
					call.sessionId === sessionId &&
					ctx.session.id === sessionId &&
					ctx.session.generation === generation &&
					allowRoot(workspace);
				if (!profileActive()) {
					return response("CONFLICT", {
						ok: false,
						op: "maintain",
						write: true,
						readOnly: false,
						outcome: "not_committed",
						error: { code: "CONFLICT", message: "Session or project changed before profile preview" },
					});
				}
				const failProfile = (
					code: string,
					message: string,
					outcome: "not_committed" | "unknown" = "not_committed",
				) =>
					response(code, {
						ok: false,
						op: "maintain",
						write: true,
						readOnly: false,
						outcome,
						error: { code, message },
					});
				const preview = previewProfileAction({ agentDir, action, payload, clock: previewClock });
				if (!preview.ok) {
					return failProfile(
						preview.error.code,
						preview.error.message,
						preview.outcome === "unknown" ? "unknown" : "not_committed",
					);
				}
				const requestId = randomUUID();
				const body = [
					preview.data.summary,
					`Op: workflow_apply maintain ${action}`,
					`Preview digest: ${preview.data.previewDigest}`,
					`Base state hash: ${preview.data.baseStateHash ?? "(none)"}`,
					"Single explicit confirmation; cancel/deny writes nothing.",
				].join("\n");
				const answer = await ctx.decisions.request({
					kind: "workflow_apply",
					title: "Workflow maintain",
					body,
					requestId,
				});
				if (answer.requestId !== requestId || answer.action !== "approve") {
					return failProfile("USER_CANCELLED", "user did not confirm; zero writes");
				}
				if (!profileActive()) {
					return failProfile("CONFLICT", "Session or project changed during confirmation; zero writes");
				}
				// Re-preview within the same tool call; use a stable clock timestamp so
				// a no-change preview digest stays identical across confirmation.
				const recheck = previewProfileAction({ agentDir, action, payload, clock: previewClock });
				if (
					!recheck.ok ||
					recheck.data.previewDigest !== preview.data.previewDigest ||
					recheck.data.baseStateHash !== preview.data.baseStateHash
				) {
					return failProfile("CONFLICT", "profile changed after confirmation; re-preview required (zero writes)");
				}
				const result = await applyProfileAction({
					agentDir,
					action,
					payload,
					clock: previewClock,
					confirm: {
						previewDigest: recheck.data.previewDigest,
						baseStateHash: recheck.data.baseStateHash,
					},
					actor: { kind: "user", source: "host" },
				});
				if (!result.ok) {
					return failProfile(
						result.error.code,
						result.error.message,
						result.outcome === "unknown" ? "unknown" : "not_committed",
					);
				}
				return response("OK", {
					ok: true,
					op: "maintain",
					write: true,
					readOnly: false,
					outcome: result.outcome,
					result: result.data,
					...(result.warnings ? { warnings: result.warnings } : {}),
				});
			}
			const plan = planChange(input);
			const patch = plan && "planId" in plan ? plan : undefined;
			const disc = discussionChange(input);
			const recordChange =
				isPlainObject(input) && typeof input.op === "string" && recordWriteOps.includes(input.op)
					? input
					: undefined;
			const deficiency = isPlainObject(input) && input.op === "deficiency_add";
			const maintenance = isPlainObject(input) && input.op === "archive" ? input : undefined;
			const recovering = isPlainObject(input) && input.op === "save_recover" && Object.keys(input).length === 1;
			const saving = isPlainObject(input) && input.op === "save_content";
			const judgment =
				isPlainObject(input) && typeof input.op === "string" && judgmentOps.includes(input.op) ? input : undefined;
			const run =
				isPlainObject(input) && typeof input.op === "string" && runPlanOps.includes(input.op) ? input : undefined;
			const phaseChange =
				isPlainObject(input) && typeof input.op === "string" && phaseWriteOps.includes(input.op)
					? input
					: undefined;
			const ownerChange =
				isPlainObject(input) &&
				typeof input.op === "string" &&
				(ownerWrites.includes(input.op) || companionOps.includes(input.op))
					? input
					: undefined;
			const tracked =
				!!patch ||
				!!maintenance ||
				!!ownerChange ||
				!!phaseChange ||
				!!run ||
				saving ||
				!!judgment ||
				deficiency ||
				!!recordChange;
			const journaled = !!(plan || disc || tracked);
			const op = recovering
				? "save_recover"
				: maintenance
					? "archive"
					: ownerChange
						? ownerChange.op
						: phaseChange
							? phaseChange.op
							: run
								? run.op
								: recordChange
									? recordChange.op
									: deficiency
										? "deficiency_add"
										: (judgment?.op ?? (saving ? "save_content" : (plan?.op ?? disc?.op ?? "save")));
			const fail = (code: string, message: string, unknown = false) =>
				response(code, {
					ok: false,
					op,
					write: true,
					outcome: unknown ? "unknown" : "not_committed",
					error: { code, message },
				});
			const change = proposal(input);
			if (!plan && isPlainObject(input) && input.op === "plan")
				return fail(
					"INVALID_INPUT",
					"Expected {phaseId,content} or {phaseId,planId,before,after} within the same phase. Do not combine.",
				);
			if (!change && !journaled && !recovering)
				return fail("INVALID_INPUT", "Invalid save, PLAN synchronization or discussion fields");
			let ownedPending: { archive: string; journal: string; log?: OwnedLog } | undefined;
			const digest = inputDigest(input);
			const timestamp = localTimestamp(new Date());
			const date = timestamp.slice(0, 10);
			let budget: unknown;
			const active = () =>
				(!run || inputDigest([writer.budget?.()]) === inputDigest([budget])) &&
				!call.signal?.aborted &&
				call.cwd === workspace &&
				call.sessionId === sessionId &&
				ctx.session.id === sessionId &&
				ctx.session.generation === generation &&
				digest === inputDigest(input) &&
				allowRoot(workspace) &&
				allowRoot(base) &&
				currentWriter(workspace, writer.lock, ownedPending)?.identity === writer.identity;
			let writing = false;
			return withReadRoots([workspace], async () => {
				try {
					if (run) budget = writer.budget?.();
					if (recovering) ownedPending = pendingOwner(base);
					if (!active()) return fail("CONFLICT", "Project, session or policy changed");
					const recovery = recovering ? previewRecovery(base) : undefined;
					const content = saving ? normalizeContent(input) : undefined;
					if (content && existsSync(join(base, ".save-backups", `${content.opId}.json`)))
						return fail("REPLAY_REJECTED", "Save already recorded. Inspect the receipt before proceeding.");
					const memory = maintenance
						? previewRepositoryMemory(
								base,
								maintenance,
								randomUUID().replaceAll("-", "").slice(0, 16),
								call.signal,
							)
						: undefined;
					const phasePreview = phaseChange
						? previewPhaseWrite(base, phaseChange, timestamp, allowRoot)
						: undefined;
					const build = () =>
						memory ??
						phasePreview ??
						(run
							? previewRunPlan(base, run, timestamp, allowRoot, budget, writer.runDispatch)
							: recordChange
								? previewRecordWrite(base, recordChange, timestamp, allowRoot)
								: deficiency
									? previewDeficiency(base, input, date)
									: judgment
										? previewJudgment(base, judgment, timestamp, allowRoot)
										: content
											? previewContent(base, content, timestamp, ctx, call.toolCallId, allowRoot)
											: disc
												? previewDiscussion(base, disc, date, allowRoot)
												: plan
													? previewPlan(base, plan, planReads)
													: preview(base, change!, date));
					const first = recovery
						? { ...recovery, edits: [], result: {}, stateHash: "" }
						: ownerChange
							? companionOps.includes(String(ownerChange.op))
								? await previewCompanion(controller, agentDir, workspace, ownerChange, allowRoot, call.signal)
								: await previewOwner(controller, workspace, ownerChange, allowRoot, call.signal)
							: build();
					const companion =
						ownerChange && companionOps.includes(String(ownerChange.op))
							? (first as Awaited<ReturnType<typeof previewCompanion>>).companion
							: undefined;
					if (!first.edits.length && !companion && !recovery)
						return response("OK", { ok: true, op, write: true, outcome: "committed", result: first.result });
					const requestId = randomUUID();
					const body = [workspace, ...first.lines, first.digest].join("\n");
					const summary = "reviewSummary" in first ? first.reviewSummary : undefined;
					const answer = await ctx.decisions.request({
						kind: "workflow_apply",
						title: first.title,
						body,
						...(summary ? { reviewSummary: [workspace, ...summary].join("\n") } : {}),
						requestId,
					});
					if (answer.requestId !== requestId || answer.action !== "approve")
						return fail("USER_CANCELLED", "No changes made");
					const assertActive = () => {
						if (!active()) throw new Error("Project changed");
					};
					// The content preview captures all source files and the live branch. Reuse it
					// across the approval/lock boundary instead of re-projecting every entry.
					const unchanged = () =>
						active() &&
						(recovery ? recovery.recheck() : tracked ? first.recheck(0) : build().digest === first.digest);
					if (!unchanged())
						return fail(
							"CONFLICT",
							patch
								? "PLAN, phase status or project changed after preview. Inspect " +
										patch.planId +
										" again to compare and propose a new edit."
								: "Project changed during confirmation",
						);
					if (memory) {
						await memory.materialize();
						if (!unchanged()) return fail("CONFLICT", "Archive changed during preparation");
					}
					const { toolCallId } = call;
					return withWriteAccess(
						{ projectRoot: base, sessionId, toolCallId, digest, assertActive, unchanged },
						() => {
							const lockPath = join(base, ".physgo.lock");
							const fd = openSync(lockPath, existsSync(lockPath) ? "r+" : "wx", 0o600);
							try {
								const held = () => {
									const st = fstatSync(fd),
										current = lstatSync(lockPath);
									return st.isFile() && st.nlink === 1 && st.dev === current.dev && st.ino === current.ino;
								};
								if (!held() || !writer.lock(fd) || !held() || !unchanged())
									return fail("CONFLICT", "Project busy or changed");
								if (recovery) {
									writing = true;
									const result = recovery.settle(() => held() && active());
									return response("OK", { ok: true, op, write: true, outcome: "committed", result });
								}
								const archive = run
									? ".run-backups"
									: judgment
										? ".review-backups"
										: memory || content || deficiency || recordChange || ownerChange
											? ".save-backups"
											: disc
												? ".discussion-backups"
												: plan || phaseChange
													? ".plan-backups"
													: ".context-backups";
								const folder = join(base, archive);
								const name = content?.opId ?? sha256Hex(JSON.stringify([sessionId, toolCallId]));
								const marker = join(folder, "pending.json");
								const backupId = content ? sha256Hex(randomUUID()) : name;
								const backups: string[] = [];
								// A status update can be followed by a second, conditional dirty clear.
								// Back up the original once and retain both hashes for interrupted saves.
								const targets = first.edits.filter(
									(e, i, all) => all.findIndex((a) => a.file === e.file) === i,
								);
								const entries =
									companion?.entries ??
									targets.map(({ file, before, after }, i) => ({
										file,
										backup: before === null ? null : journaled ? `${backupId}-${i}.bak` : `${name}.md`,
										before: before === null ? null : sha256Hex(before),
										after: sha256Hex(first.edits.findLast((e) => e.file === file)!.after),
										...(first.edits.findLast((e) => e.file === file)!.after !== after
											? { intermediate: sha256Hex(after) }
											: {}),
									}));
								const receipt = join(folder, `${name}.json`);
								if (journaled && existsSync(receipt))
									return fail("REPLAY_REJECTED", "Previous operation. Inspect before retrying.");
								ensurePrivateDir(folder);
								if (companion) {
									backups.push(...companion.backup(folder, name));
									if (!held() || !unchanged()) return fail("CONFLICT", "Source changed before publication");
								}
								const trees =
									ownerChange && !companion
										? (first as Awaited<ReturnType<typeof previewOwner>>).directories
										: undefined;
								const journalData = {
									...(companion ? { backups } : {}),
									...(trees ? { directoryBackup: name + "-trees", directories: trees.entries } : {}),
									op,
									previewDigest: first.digest,
									...(memory || patch ? { opId: name, status: "pending" } : {}),
									...(patch ? { kind: "plan_patch", phase: patch.phaseId, planId: patch.planId } : {}),
									entries,
									...(content
										? {
												kind: "save_content_operation_receipt",
												backupId,
												finalDirty: content.normalized.clearDirty
													? false
													: content.normalized.preconditions.dirty,
												schemaVersion: 1,
												status: "pending",
												opId: content.opId,
												contentHash: content.contentHash,
												phase: content.normalized.phase,
												expectedRevision: content.revision,
												finalRevision: "revision" in first.result ? first.result.revision : undefined,
												clearDirty: !!content.normalized.clearDirty,
												verified: 0,
											}
										: {}),
								};
								let latestReceipt = JSON.stringify(journalData);
								// Publish the interruption marker before the first save backup.
								if (content || memory || patch) {
									writeFileAtomic(marker, latestReceipt, { createOnly: true });
									ownedPending = { archive, journal: latestReceipt };
									if (!held() || !unchanged()) throw Error("Project changed during backup");
								}
								for (const [i, { before }] of targets.entries()) {
									const file = entries[i].backup;
									if (!file || before === null) continue;
									const path = join(folder, file);
									if (existsSync(path))
										return fail("REPLAY_REJECTED", "Previous save attempt exists. Inspect before retrying.");
									writeFileAtomic(path, before, { createOnly: true });
									if (document(folder, file, true) !== before) throw new Error("Backup readback failed");
									backups.push(join("PhysGo", archive, file));
								}
								if (!held() || !unchanged()) return fail("CONFLICT", "Backup or project changed");
								if (journaled) {
									const journal = latestReceipt;
									writeFileAtomic(receipt, journal, { createOnly: true });
									if (!held() || !unchanged() || document(receipt, "", true) !== journal)
										throw new Error("Changed before write");
									if (!ownedPending) writeFileAtomic(marker, journal, { createOnly: true });
									ownedPending = { archive, journal };
								}
								const recordProgress = (n: number, committed = false) => {
									if (!tracked) return;
									if (
										!held() ||
										!active() ||
										document(receipt, "", true) !== latestReceipt ||
										!first.recheck(n)
									)
										throw new Error("Unverified save progress");
									latestReceipt = JSON.stringify({
										...journalData,
										status: committed ? "committed" : "pending",
										verified: committed ? entries.length : Math.min(n, entries.length),
										...(committed ? { result: first.result } : {}),
									});
									writeFileAtomic(receipt, latestReceipt);
									if (document(receipt, "", true) !== latestReceipt)
										throw new Error("Receipt readback failed");
								};
								writing = true;
								if (companion)
									companion.publish(() => held() && active() && document(receipt, "", true) === latestReceipt);
								if (trees) {
									const location = name + "-trees";
									trees.publish(
										join(folder, location),
										() => held() && active() && document(receipt, "", true) === latestReceipt,
										() => first.recheck(0),
									);
									backups.push(join("PhysGo", archive, location));
								}
								let publishedEdits = 0;
								const closure = "closeJournal" in first ? first.closeJournal : undefined;
								const startClose = "beforeClose" in first ? first.beforeClose : 0;
								const closing = closure
									? createCloseLog(
											base,
											closure,
											first.edits
												.slice(startClose, content?.normalized.clearDirty ? -1 : undefined)
												.filter((e) => !e.file.endsWith("/status.json")),
											held,
										)
									: undefined;
								try {
									for (const [index, { file, before, after }] of first.edits.entries()) {
										const ignoreFile = op === "project_ensure_ignore" && file === ".gitignore";
										const path = join(ignoreFile ? workspace : base, file);
										if (
											!held() ||
											!active() ||
											!first.recheck(index) ||
											(tracked && document(receipt, "", true) !== latestReceipt) ||
											(existsSync(path) ? document(path, "", true) : null) !== before
										)
											throw new Error("Target changed");
										if (closing && index === startClose) {
											if (!ownedPending) throw new Error("Missing save receipt");
											ownedPending.log = closing.log;
											closing.write("preflight");
										}
										if (index === 0)
											phasePreview?.createPhase?.(
												() => held() && active() && document(receipt, "", true) === latestReceipt,
											);
										if (
											memory ||
											run ||
											disc?.op === "discussion_raw" ||
											ownerChange?.op === "server_approve"
										)
											ensurePrivateDir(dirname(path));
										if (ownerChange && !allowRoot(dirname(path))) throw Error("Publication directory denied");
										const published =
											"publishSnapshot" in first &&
											first.publishSnapshot?.(
												file,
												() =>
													held() &&
													active() &&
													first.recheck(index) &&
													document(receipt, "", true) === latestReceipt,
											);
										if (ignoreFile) {
											withWriteAccess(
												{ ...currentWrite(), projectRoot: workspace, onlyProjectIgnore: true },
												() => writeFileAtomic(path, after, { createOnly: before === null }),
											);
										} else if (!published) writeFileAtomic(path, after, { createOnly: before === null });
										publishedEdits = index + 1;
										if (document(path, "", true) !== after) throw new Error("Write failed");
										if (closing?.log.value && index >= startClose) {
											if (file.endsWith("-SUMMARY.md")) closing.write("summary");
											else if (file.endsWith("CONTEXT.md")) closing.write("promotion");
											else if (file.endsWith("/.physgo-status.json")) {
												closing.write("acceptance");
												if (!first.recheck(index + 1)) throw new Error("Closure readback failed");
												closing.remove();
											}
										}
										if (index + 1 < first.edits.length) recordProgress(index + 1);
									}
								} catch (error) {
									if (closing?.log.value && held() && active()) closing.restore();
									if (memory && held() && active() && document(receipt, "", true) === latestReceipt) {
										for (const edit of memory.edits.slice(0, publishedEdits).reverse()) {
											const path = join(base, edit.file);
											if (!existsSync(path) || document(path, "", true) !== edit.after) continue;
											if (edit.before === null) unlinkSync(path);
											else writeFileAtomic(path, edit.before);
										}
										if (memory.recheck(0) && held() && active()) {
											writeFileAtomic(receipt, JSON.stringify({ ...journalData, status: "rolled_back" }));
											unlinkSync(marker);
											return fail("CONFLICT", "Record maintenance rolled back");
										}
									}
									throw error;
								}
								if (
									!held() ||
									!active() ||
									!first.recheck(first.edits.length) ||
									sha256Hex(document(base, "state.json", true)) !== first.stateHash
								)
									throw new Error("Readback failed");
								if (journaled) {
									recordProgress(first.edits.length, true);
									if (!active() || !held() || !first.recheck(first.edits.length))
										throw new Error("Save no longer verified");
									unlinkSync(marker);
									if (run && "arm" in first) first.arm?.(sessionId, generation);
								}
								if (call.onFileWrite) {
									for (const { file, before, after } of first.edits) {
										const root = op === "project_ensure_ignore" && file === ".gitignore" ? workspace : base;
										call.onFileWrite(join(root, file), before, after);
									}
								}
								return response("OK", {
									ok: true,
									op,
									write: true,
									readOnly: false,
									outcome: "committed",
									result: {
										...first.result,
										backups,
										...(!journaled ? { backup: backups[0] } : {}),
										previewDigest: first.digest,
										sha256: entries[entries.length - 1].after,
										stateChanged: first.edits.some((e) => e.file === "state.json"),
									},
								});
							} finally {
								closeSync(fd);
							}
						},
					);
				} catch (error) {
					if (!writing && error instanceof Error && error.message === "GIT_DISABLED")
						return fail(
							"GIT_DISABLED",
							"Local Git requires the configured Git connector. Enable local Git before creating a formal project.",
						);
					if (!writing && error instanceof WorkflowOperationError) return fail(error.code, error.message);
					if (patch)
						return writing
							? fail(
									"UNKNOWN",
									"Interrupted PLAN change. Check PhysGo/.plan-backups/pending.json and save_plan before save_recover. Do not retry.",
									true,
								)
							: fail(
									"CONFLICT",
									"Check for conflicting plan numbers, ambiguous files, invalid format or locked status. Reinspect the target before editing.",
								);
					if (!writing && error instanceof DeficiencyError) return fail("INVALID_INPUT", error.message);
					if (!writing && error instanceof SavePlanError) return fail(error.reason, error.message);
					return writing
						? fail("UNKNOWN", "Read back the project before any further action. Do not retry.", true)
						: fail(
								"CONFLICT",
								"Check project format, plan declaration, status, duplicate entry, pending writes and project lock.",
							);
				}
			});
		},
	});
	return applyOps;
}
