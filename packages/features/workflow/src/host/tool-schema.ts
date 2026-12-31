export const LOCAL_ACTIONS: Readonly<Record<string, readonly string[]>> = {
	"run-plan": [
		"gate",
		"init",
		"update",
		"dispatch",
		"cancel",
		"reconcile",
		"late_result",
		"complete",
		"pause",
		"resume",
		"revise",
	],
	review: ["independent", "verify", "content", "deep_review", "peer", "handoff"],
	literature: ["search", "watch", "survey", "reference_import", "note_update", "claim_report", "citation_audit"],
	derivation: ["brief", "checkpoint", "review", "proof"],
	code: [
		"plan",
		"execute",
		"review",
		"logic_memory_preview",
		"logic_memory_apply",
		"logic_memory_backup",
		"logic_memory_restore",
	],
	manuscript: [
		"init_project",
		"write_brief",
		"write_draft",
		"write_section",
		"review",
		"translate",
		"translate_check",
		"compile",
		"render",
		"backup",
		"restore",
		"export_bib",
	],
	connector: [
		"transfer",
		"status",
		"srvstatus",
		"read",
		"write",
		"upload",
		"download",
		"plan",
		"list_plans",
		"approve",
		"execute",
		"update_md",
		"register_readonly_script",
		"revoke_readonly_script",
		"bind",
		"unbind",
		"push",
		"pull",
		"diff",
		"revoke",
	],
	maintain: [
		"phase_mark_stale",
		"set_conventions",
		"set_contract",
		"record_deficiency",
		"reminder_create",
		"reminder_ack",
		"reminder_resolve",
		"profile_add",
		"profile_update",
		"profile_pause",
		"profile_resume",
		"profile_delete",
		"profile_mark_reviewed",
	],
};
export const LOCAL_OPS = [
	...Object.keys(LOCAL_ACTIONS),
	"init",
	"plan",
	"advance",
	"save",
	"record",
	"discuss",
	"close",
	"archive",
] as const;

// Pi tool JSON schemas for the two P0 semantic tools (root additionalProperties:false).
// Per-op payload closure is enforced in host/contract.ts and host/tools.ts.
// The long payload descriptions are model-visible documentation for natural-language use.

import { READ_OPS } from "./contract.ts";
import { FLAT_READ_FIELDS } from "./flat-read.ts";
import { FLAT_APPLY_FIELDS } from "./flat-write.ts";
import { recordQueryParameters } from "./record-query.ts";

const READ_PAYLOAD_DESCRIPTION = [
	"Per-op payload (closed; read-only; never writes/approves/accepts):",
	"- resume {phaseId?}: research context, focus phase/plan, conclusion/conditions/limits, rejected routes, open questions, next action, handoff, ROADMAP/CONTEXT pointers.",
	'- inspect {target, ...}: state; phase {phaseId?}; plan {phaseId, planId?}; roadmap; context; project; discussion {phaseId, currentOnly?}; records {phaseId?, recordKind?:"result"|"negative"|"review"|"close"|"checkpoint"|"claim-source", recordId?, query?, limit?}; archive {action?:"list"|"show"|"verify", packageId?}; guides {guide?, limit?}; references {query?|recordId?, limit?} (includes read-only legacy PhysGo/reference listing when present); logic-memory {computeDir: configured id, never raw path}; capabilities; connectors {connector?, action?, alias?, remotePath?, maxOutputBytes?, status?, scriptPath?, scriptSha256?, args?} (connector:"ssh" without action checks local settings only. status|list_plans are local. Terminal aliases are resolved on demand. srvstatus with alias is a requested live check. read|readonly_script require alias, registered scripts require exact target/hash/args. connector:"overleaf" with action status|diff. Optional projectId on diff must match the current binding. Status is local only. Diff reads the bound project remotely when requested. Writes use workflow_apply); manuscript; literature; derivation; code; run-plan {runId?|phaseId?}; conventions; deficiencies; reminders; profile {action?:"search"|"review"|"history", profileId?, query?, directions?, methods?, status?, includeInactive?, since?, limit?}. limit 1..100.',
	'- health {scope?:"project"|"phase", phaseId?, includeInfo?}: engineering + research-semantic checks; read-only, never repairs.',
	'- review {phaseId, kind?: "content"|"code"|"derivation"|"peer"|"computation"|"manuscript"|"literature"|"general"}: current plan checks + latest review binding/staleness (advisory, acceptance:false); this read never persists or closes a phase.',
	'- audit {kind: "citation"|"units"|"tex"|"translation"|"report-numbers"|"claim-source"|"manuscript-evidence"|"computation", phaseId?, path?, target?, source?, recordId?, reportText?, sourceText?, tolerance?, whitelist?, glossary?, limit?; computation: computeDir configured id + expected:[{slot,path,sha256?,bytes?,label?,columns?}], observedPaths?, samples?, overlaps?, limits?, declaredOutputColumns?, reportedLogs?}: local checks only. Report findings/uncovered. No network, compilation, visual verification or acceptance. Computation checks authorized artifact facts, never scientific correctness.',
	'- flat reads (top-level fields, omit payload): formal_discussions {phase}, formal_plans {phase}, resolve_record {query:"02-01"|"Discuss 02-01"|"Plan 02-01"} (ambiguous same-number Discuss/Plan returns question), save_work_records {}, save_work_snapshot {} (host uncompressed main/subagent/background snapshot, scoped to current session).',
].join("\n");

const payloadPolicy =
	"Closed payload per op. Never supply host identity, approval, roots, previewDigest or baseStateHash. Separate one-time permission and preview confirmation, unless a matching Overleaf push grant skips repeat confirmation. Denial cancels the write.";
const profileHelp =
	"- maintain profile_add|profile_update|profile_pause|profile_resume|profile_delete|profile_mark_reviewed manage the user research profile sidecar (no project writes; secrets/approval fields rejected).";
const manuscriptHelp =
	"- manuscript compile requires enabled TeX and a process port. render {path: PDF,firstPage?,lastPage?} produces PNGs, visually unverified until inspected. Confirm backup/restore.";
const connectorHelp =
	'- connector {connector:"ssh"|"overleaf", action}: enabled host ports only. No credentials or approvalKey. Read-only status/diff or SSH list_plans, srvstatus, read, readonly_script via workflow_read inspect target=connectors. Use connectors Skill when needed.\nSSH transfer {alias,direction:"upload"|"download",localPath,remotePath,paths?} for directories. plan {planAction:"write"|"upload"|"download"|"execute"|"update_md",alias,remotePath?,localPath?,content?,commands?|remoteCommands?,managedSection?,line?}. write/upload/download/update_md only plan. Confirm target, paths, commands, content, overwrite and backup. Separate approve {planId,planDigest?,fingerprint?}, execute {planId,planDigest?,receipt,content?} once, no auto-retry. register_readonly_script {alias,scriptPath,scriptSha256,allowedArgs?,description?,overwrite?}, revoke_readonly_script {registrationId?|alias+scriptPath,scriptSha256?}. Local, target-bound, no auto-run. Static readOnlyScripts take precedence.\nOverleaf uses a 24-hex projectId. Local bind {projectId,localRoot?,label?,rebind?}, unbind {projectId?}, revoke. Only explicit diff or push/pull {paths?} may contact that project. Preview, backup, verify, stop on conflict. A session branch push grant only for identical binding, localRoot, file scope and remote revision. No inheritance on fork/new session. Rebinding/unbinding or revoke invalidates the grant. git remains DISABLED (not wired in 0.0.11).';

function actionHelp(op: string, actions: readonly string[]) {
	return `- ${op} {action: ${actions.join("|")}, ...}`;
}
export const STANDALONE_APPLY_DESCRIPTION = [
	payloadPolicy,
	profileHelp,
	manuscriptHelp,
	connectorHelp,
	actionHelp("manuscript", LOCAL_ACTIONS.manuscript!),
	actionHelp("connector", LOCAL_ACTIONS.connector!),
].join("\n");

const APPLY_PAYLOAD_DESCRIPTION = [
	payloadPolicy,
	'- init {project:{name, mode?:"standard"|"free"}, git?}: creates state/state.json; git is required for formal new projects (local Git init, no remote); existing files preserved, refuses conflicting project state.',
	'- plan {phaseId, targetPlanState?:"draft"|"approved", content?, planId?, phase?:{slug,title,kind?}}: omit planId to auto-number. First plan may submit content + approved for explicit user confirmation; existing drafts must match. No execution or acceptance.',
	"- advance {phaseId, transition, reason?}: approve_plan (alias of plan targetPlanState=approved), start, complete, enter_review, block, unblock, reopen, reset, add_phase (slug,title,kind?,oneLine?,phaseId?); approved != running != done != accepted; illegal transitions fail closed.",
	'- discuss {action:"add"|"append"|"update", phaseId?, discussionId?, title?, summary?, body?, status?:"open"|"decided"|"deferred"|"superseded"|"reopened"|"rejected", refs?}: formal per-phase Discuss file NN-MM-DISCUSS.md with independent numbering from PLAN; add starts at 01 and never reuses old numbers; append keeps prior entries and updates status/summary. Does not approve/start a plan.',
	'- save {phaseId?, planId?, focus?:{phaseId?,planId?,todoId?}|null, focusPhaseId?, oneLine?, keyResult?, nextStep?, contextEntry?:{kind?:"progress"|"handoff"|"note",summary,refs?}, todos?:[{id?,phaseId?,text,status?:"open"|"doing"|"done"}], synthesis?:{method?:{summary,refs?},code?:{summary,refs?},data?:{summary,refs?},limitsAndOpen?:[{summary,refs?}],negativeResults?:[{summary,refs?}]}, handoff?:{note,nextAction?,resumePointer?}, livingDoc?:{relativePath,sectionId?,body?,fullContent?}, guide?:{name,note}, addLimit?, addNegative?, records?:[{id,kind,status,summary,version?,refs?,at?,phaseId?,source?}], referenceNotes?:[{key, section:"问题"|"方法"|"结论"|"与本研究关系"|"引用注意", content, expectedExistingHash?}], files?: string[], message?: string}: state/state.json, STATE.md, CONTEXT.md, scoped local Git only. Report Git separately. Idempotent records (adopted/completed/unknown/withdrawn/late/running/rejected/blocked/failed/pending/resolved). Remove withdrawn decisions from active state. Preserve handwritten reference notes. No acceptance.',
	"- record discriminated by type:",
	'  * result {phaseId, description, planId?, outcome?:"positive"|"negative"|"inconclusive"|"conditional", equation?, units?, validity?, verified?:"unverified"|"machine" (machine-checked requires a readable same-version structured pg-check-record-1 check record in evidenceRefs; paths/URLs/notes/exit-0 logs are insufficient; "reviewed" cannot be self-declared), verifiedNote?, evidenceRefs?|refs?, select?}; type=negative requires outcome=negative (or omit outcome); type=result without outcome defaults to inconclusive (not positive).',
	'  * discussion {phaseId, kind, status:"open"|"decided"|"deferred"|"reopened"|"rejected"|"superseded", summary, reason?, scope?, reconsiderIf?, supersedes?, reopens?, refs?|evidenceRefs?, raw?/rawMarkdown? (relative existing file pointer)}; append-only, non-evidence/approval/acceptance.',
	"  * checkpoint {phaseId, planId?, summary, assumptions?, open?, done?, next?, evidenceRefs?}; requires planState=running.",
	'  * claim-source {phaseId, claim|claimId, statementId?, verdict:"supported"|"contradicted"|"insufficient"|"ambiguous", locator (required for supported/contradicted; optional for insufficient/ambiguous), source (required for supported/contradicted; optional otherwise), notes? (not evidence), refs?|evidenceRefs?, version?, sourceKind?|readDepth?("metadata-only"|"abstract"|"full-text"|"supplement"|"program-output"), quote?, context?, retrievedAt?, contentHash?, supersedes?}; notes are never evidence; metadata-only/abstract cannot support or contradict; one record = one source judgment; reusing claimId with a different source/version is rejected (new claimId required; supersedes links a new claimId to the superseded record).',
	'  * review {phaseId, kind?, verdict?:"pass"|"pass_with_conditions"|"conditional"|"inconclusive"|"fail"|"negative"|"blocked", summary, findings?, uncovered?, machineChecks?, refs?|evidenceRefs?, outcome?, limitations?, unresolved?, criteria?, planCriteria?, provenance?:{reviewerDispatchId?, reviewMode?, independenceClaimed?, sameSource?}, reviewerDispatchId?, reviewMode?, independenceClaimed?, sameSource?, staleReasons?}; latest REVIEW.json, advisory acceptance:false. Unique C<digits> criteria. Provenance unverified and cannot assert both independence and sameSource. Recheck current state/content before close.',
	'  * reference {key, metadata:{title,author|authors,year,type?|entryType?:"article"|"book"|"preprint", doi?, arxiv?|eprint?, version?, journal?|venue?, url?, locator?, refs?}|flat same fields, notes?, sourceRef?, content?/mainContent?/main?, update?, expectedExistingHash?}; offline append-only references/ref.bib; duplicate key conflicts unless explicit update with expectedExistingHash.',
	'  * guide {topic (safe ASCII guides/<topic>.md), content, mode:"append", scope?:"project"}; project guides only, preserves human content.',
	"- literature search/watch require connectors.web.enabled plus host WebConnectorPort (disabled by default; offline never fabricates live results); note_update {key, section, content, expectedExistingHash?} appends W04 reading notes (idempotent, preserves handwritten bytes, expectedExistingHash mismatch CONFLICT zero writes); claim_report retains version/readDepth/quote/supersedes and adds statementGroups; notes are never evidence.",
	profileHelp,
	'- close {phaseId, planId?, workCompletion?:"done"|"incomplete", note?, science?:{assessment?:"supported"|"conditional"|"refuted"|"inconclusive", summary, limits?, open?, evidenceRefs?}, verdict?|science.assessment?, acceptanceScope?:"full"|"limited"|"none", outcome?, summaryMarkdown|summary, conditions?, limitations?, unresolved?, negativeResults?, evidenceRefs?}: only acceptance path. Explicit user confirmation, in_review, planState done, fresh review bound to state and scientific content. Carry forward limitations and unresolved evidence. Incomplete, negative, conditional or inconclusive work cannot become full/positive.',
	'- archive {action:"archive"|"restore", ...}: archive type:"phase"|"records"|"history", reason, phaseId?/scope?/recordIds?/before?/keepRecent?/allowUnaccepted?/unacceptedReason?; restore packageId, targetPhaseId?, reason?; phase archive requires accepted or explicit unaccepted reason; manifest/log/head/stub verified; big files kept as externalRefs (sha256); restore verifies conflicts fail-closed. For /wf-save-work --maintain only, use {action:"records",memory:{basis,keep,move}}.',
	'- review {action:"independent", mode:"blind"|"internal"|"peer", scope, seatPreset?:"single"|"three"|"five", topic?:public query required for peer} requests isolated advisory seats only. For peer verify claims with onlineChecks and original text. review {action:"verify"|"content"|"deep_review"|"peer"|"handoff", phaseId?, verify fields: criteria:[string|{criterion_id?:"C<digits>", criterion, verdict?:"pass"|"fail"|"uncovered"|"waived", evidence?, note?}], evidence?, verdict?, planCriteria?:["C<digits>"], provenance?, limitations?, unresolved?, outcome?, staleReasons?, waived?:string[]}: check real files per criterion. Missing evidence stays uncovered, never a pass. Partial reviews recheck merged criteria. IDs unique, all explicit or all implicit, planCriteria must match. Waivers require user authority. Peer review only on explicit request: public identifiers, 1/3/5 seats. Offline/unverified onlineChecks stay uncovered. No acceptance.',
	'Local run-plan requires approved PLAN. Small solo tasks require actual file evidence. For review of existing files use reviewOf main or user with backgroundFiles. Dispatch requires enabled subagents. For independent review budget a second dispatch and reviewer role. Enable multiPlan with a shared budgetId and maxSubagents=2 only for explicit parallel plans. init {phaseId, budgetId?, multiPlan?, budget?:{maxSubagents?,maxRounds?,maxDurationMs?,maxDispatches?,roles?:["worker"|"reviewer"]}}, dispatch {phaseId, role? (omit if unique or reviewOf), taskMode?, brief:worker task string|{objective,backgroundFiles?,constraints?,outputFormat?}, criterionIds?, reviewOf?, dispatchId?}. Review requires originals, reviewOf and criterionIds, always fresh. Other actions: update, pause {reason?}, resume, revise {reason, affectedCriteria?, affectedDispatchIds?} against a freshly approved PLAN, reconcile {phaseId,dispatchId} by host receipt only, late_result (isolated, status unchanged), cancel. Complete validates conditions per criterion and stops at awaiting_acceptance|partial; never writes acceptance.',
	"- code execution requires the host process port. LOGIC-MEMORY actions use a configured computeDir id.",
	manuscriptHelp,
	connectorHelp,
	...Object.entries(LOCAL_ACTIONS).map(([op, actions]) => actionHelp(op, actions)),
].join("\n");

export const WORKFLOW_READ_TOOL_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	required: ["op"],
	properties: {
		op: {
			type: "string",
			enum: [...READ_OPS, ...Object.keys(FLAT_READ_FIELDS)],
			description:
				"Read-only. Use resume for a handoff, inspect for targeted evidence, health for consistency, review for staleness or audit for local checks.",
		},
		source: { type: "string", description: "save_work_snapshot: read a listed main, child or log range" },
		offset: { type: "integer", minimum: 0 },
		phase: { type: "string" },
		query: { type: "string" },
		...recordQueryParameters,
		packageId: { type: "string" },
		packageType: { type: "string" },
		deep: { type: "boolean" },
		payload: {
			type: "object",
			description:
				READ_PAYLOAD_DESCRIPTION +
				" For flat requests omit payload. For code and derivation inspect or apply, keep the same optional planId and taskId across calls (work/<planId>[-taskId], legacy materials keep their existing paths). Use phase for phase/discussion/resume/phase_refs/phase_next_decimal, query for phase_resolve, resultId for result_show, term for result_search and packageId for archive_show/verify.",
		},
	},
} as const;

export const WORKFLOW_APPLY_TOOL_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	required: ["op"],
	properties: {
		op: {
			type: "string",
			enum: [...LOCAL_OPS, ...Object.keys(FLAT_APPLY_FIELDS), "save_recover"],
			description:
				"Use the op for the requested project change. Approval, execution, completion and acceptance are separate.",
		},
		dir: { type: "string" },
		name: { type: "string" },
		mode: { type: "string" },
		description: { type: "string" },
		phaseType: { type: "string" },
		phase: { type: "string" },
		discussionType: { type: "string" },
		status: { type: "string" },
		summary: { type: "string" },
		key: { type: "string" },
		value: { type: "string" },
		title: { type: "string" },
		body: { type: "string" },
		discussionId: { type: "string" },
		refs: { type: "array", items: { type: "string" } },
		records: { type: "array", items: { type: "object" } },
		git: { type: "boolean", enum: [true] },
		subtypes: { type: "array", items: { type: "string" } },
		payload: {
			type: "object",
			description:
				APPLY_PAYLOAD_DESCRIPTION +
				" Required for grouped requests. For flat requests omit payload. For code and derivation inspect or apply, keep the same optional planId and taskId across calls (work/<planId>[-taskId], legacy materials keep their existing paths). project_init requires configured dir/name/mode (local Git required), phase_add description/phaseType, discussion_add phase/discussionType/status/summary, discuss_add phase/title/summary/(body)/status/refs, discuss_append phase/discussionId/(body)/status/summary/refs, convention_set key/value. Flat read ops: formal_discussions, formal_plans, resolve_record, save_work_records, save_work_snapshot.",
		},
	},
} as const;

/** Keep full operation contracts locally available without retransmitting the manual. */
export const COMPACT_READ_PARAMETERS = {
	...WORKFLOW_READ_TOOL_PARAMETERS,
	properties: {
		...WORKFLOW_READ_TOOL_PARAMETERS.properties,
		op: {
			...WORKFLOW_READ_TOOL_PARAMETERS.properties.op,
			enum: [...WORKFLOW_READ_TOOL_PARAMETERS.properties.op.enum, "help"],
		},
		payload: {
			type: "object",
			description:
				"Closed per operation. For fields use op=help query=read or apply, optionally append /operation. Flat requests omit payload.",
		},
	},
};

export function workflowHelp(query: unknown, standalone: boolean, allowApply: boolean) {
	if (typeof query !== "string") return;
	const [mode, op, ...extra] = query.split("/");
	if (extra.length || !["read", "apply"].includes(mode!) || (!allowApply && mode === "apply")) return;
	const read = mode === "read";
	const ops: readonly string[] = read
		? WORKFLOW_READ_TOOL_PARAMETERS.properties.op.enum
		: standalone
			? ["manuscript", "connector", "maintain"]
			: WORKFLOW_APPLY_TOOL_PARAMETERS.properties.op.enum;
	if (op !== undefined && !ops.includes(op)) return;
	const full = read
		? WORKFLOW_READ_TOOL_PARAMETERS.properties.payload.description
		: standalone
			? STANDALONE_APPLY_DESCRIPTION
			: WORKFLOW_APPLY_TOOL_PARAMETERS.properties.payload.description;
	const lines = full.split("\n");
	const focus = op
		? lines.filter(
				(line, i) =>
					i === 0 ||
					line.includes(op) ||
					(op === "record" && line.startsWith("  *")) ||
					(op === "run_plan" && line.includes("run-plan")) ||
					line.includes("flat ") ||
					line.includes("Flat "),
			)
		: lines;
	return "Available " + mode + " operations: " + ops.join(", ") + "\n" + (focus.length > 1 ? focus.join("\n") : full);
}
