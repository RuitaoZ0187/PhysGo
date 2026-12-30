/**
 * Thin task kickoff prompts for the 7 user-facing /wf-* commands.
 *
 * These prompts only define task intent and safety/ambiguity discipline; actual
 * reads/writes go through workflow_read / workflow_apply (permission-gated) or
 * normal file tools after explicit user confirmation. Pure module.
 */

export const WORKFLOW_TASK_COMMANDS = Object.freeze([
	"wf-resume-work",
	"wf-save-work",
	"wf-plan",
	"wf-discuss",
	"wf-brain-storm",
	"wf-health",
	"wf-run-plan",
]);

const COMMON_RULES = [
	"Target phase/plan/scope must be resolved from current PhysGo state/context and the user's message; there are no phase/plan positional parameters.",
	"If any required detail is ambiguous or missing (phase, plan type, what to persist, scope, ordering), use ask_user_question to clarify BEFORE any write or irreversible step; never guess or invent.",
	"Stay close to PhysGo v1.1.0 workflow semantics. Use workflow_read for authoritative read-only views and workflow_apply for owner writes (every workflow_apply call requires one-time user permission approval).",
	"Never write acceptance, close/reopen state, or unrelated files unless the user explicitly asks and the available workflow capability supports it.",
].join("\n");

export function buildTaskKickoff(task: string, userText?: unknown): string {
	const text = typeof userText === "string" ? userText.trim() : "";
	let taskRules = "";
	if (task === "wf-resume-work") {
		taskRules = [
			"Task: resume-work (read-only READY).",
			"Call workflow_read op=resume first. Read project markdown as needed (PhysGo/STATE.md, PhysGo/CONTEXT.md, and the focus phase PLAN) to reconstruct context.",
			"Report: current position/plan, last activity, context summary, open items, and the advisory next action. Stop at READY.",
			"Do not modify files, do not set dirty, do not start execution or treat the next action as authorization.",
		].join("\n");
	} else if (task === "wf-save-work") {
		taskRules = [
			"Task: save-work (full conversation save and handoff; no positional args and no opId parameter).",
			"First call workflow_read op=save_plan to inspect preconditions/T6/blockers; call workflow_read op=state and op=resume/phase as needed to read current position, lists, results, phase status and context.",
			"Summarize the actual work done in this conversation. If phase, plan focus, scope, or whether to record/close/promote/archive any item is ambiguous, ask the user first; never guess.",
			"Build a closed SaveContentPlan object (omit contentHash; the server validates/hashes it): phase, focusPlan?, preconditions{phaseRevision,dirty,stateDigest?} copied from save_plan.preconditions, state?{patches,results,decisions,openQuestions,pendingTodos,recordSession}, context?{entries,overview}, deficiencies?, assessments?, contentReviews?, close?, phaseAcceptance?, t6?{dispositions,attestations}, clearDirty?.",
			"T6 handling: inspect save_plan.t6Candidates candidates/gaps; include t6.dispositions covering every candidate key (accepted | superseded | irrelevant-with-reason + reason) based on the real conversation, and t6.attestations only when genuinely reviewed (e.g. indirect-writes-unknown). If candidates are unclear, ask the user. Do not fake dispositions.",
			"Rules: never fabricate acceptance/close; close requires valid assessment + content-review attestation and explicit user approval; deficiencies only for user-confirmed items; state/context text must be single-line entries; T6 incomplete or blockers mean stop and report, do not bypass.",
			"Present the proposed save summary / blockers / T6 dispositions to the user and wait for explicit confirmation before writing. Then call workflow_apply with {op:'save_content', savePlan:{...}} (permission asks once; server reconciles active receipts, checks T6 dispositions/files then executes owner primitives in order and verifies readback). Report the receipt/result; if refused, show error/blockers and next step.",
		].join("\n");
	} else if (task === "wf-plan") {
		taskRules = [
			"Task: plan (phase-level planning).",
			"Inspect state/context via workflow_read (resume/phase/review_preflight) and determine the destination phase and plan artifact: main phase plan at the phase root <NN>-PLAN.md (PhysGo/phases/<NN>-<slug>/<NN>-PLAN.md), or a specialized work/code/<NN-MM>/CODE-PLAN.md / work/derivation/<NN-MM>-PHYSICS-BRIEF.md when the phase/context calls for it.",
			"If the phase, plan type (main vs code/derivation), target artifact, or scope is unclear, ask the user first.",
			"Follow v1.1.0 plan discipline: typed declaration consistent with .physgo-phase.json, required A-sections, plan entries with big goal / verification points / work paths / method guidance / judgeable completion criteria.",
			"Present the draft to the user and wait for explicit approval before writing. After approval, write the plan file (file tools) and call workflow_apply op=phase_sync_plan for that phase.",
			"Do not start executing the plan or write assessment/acceptance.",
		].join("\n");
	} else if (task === "wf-discuss") {
		taskRules = [
			"Task: discuss (persisted discussion).",
			"Resolve the target phase from current state/context; if ambiguous, ask the user.",
			"Clarify what should be recorded: type (note/question/decision/risk), status, summary, and whether a raw file is needed. Present the proposed record(s) and wait for confirmation.",
			"Persist via workflow_apply (discussion_add to the phase-root thin index <NN>-DISCUSSION.md; optional discussion_raw under work/discussions/, discussion_supersede, discussion_pointer to project CONTEXT); verify with workflow_read op=discussion.",
			"DISCUSSION entries are non-evidence and non-approval; do not edit PLAN/state/acceptance.",
		].join("\n");
	} else if (task === "wf-brain-storm") {
		taskRules = [
			"Task: brain-storm (open ideation, NO persistence).",
			"Do not write any files, PLAN, DISCUSSION, state, or project artifacts for this task.",
			"Ask clarifying questions when the problem/constraints are unclear; explore options, tradeoffs, risks, and open questions.",
			"If the user wants conclusions recorded or turned into a plan, suggest /wf-discuss or /wf-plan afterwards.",
		].join("\n");
	} else if (task === "wf-run-plan") {
		taskRules = [
			"Task: run-plan (orchestration entry).",
			"Resolve the target plan from state/context/user message; if ambiguous, ask the user.",
			"Check project mode via workflow_read op=state (mode: free|standard; fixed at project init) and plan specialist kind via workflow_read op=run_plan. Never assume every project has a managed PLAN/brief chain.",
			"Call workflow_read op=run_plan to inspect the gate/status. If the gate is needs_init, explain and ask the user before calling workflow_apply op=run_plan_init.",
			"Stop and report blockers on blocked/drift; never guess or write assessment/acceptance.",
			"Branch by mode/specialist (ask if unclear): (A) standard project with specialist kind code|derivation|mixed: read specialist artifacts; issue a managed brief via workflow_apply op=run_plan_brief (purpose execute|blind|audit|evidence, role, taskMode, criterion as required); dispatch using brief submission_text; verify with workflow_read op=verify_brief and the exact promptText used; mismatch/missing artifacts => record failure. (B) free mode OR specialist.kind=none: managed execute brief is forbidden/not expected (engine brief_kind_forbidden for kind none); use brief-less direct subagent dispatch with full four-part brief (goal/background paths/constraints/output format), or purpose=evidence managed brief only for read-only evidence work; record dispatch without brief_id/review_mode as needed.",
			"Declare a bounded budget before dispatch (max concurrent/slots/attempts) from the plan/user; never exceed it. If workflow.json configures runPlanBudget (maxRunning/maxDispatches), the owner bridge rejects over-budget writes with run_plan_budget_exceeded (zero write). Each dispatch must carry childId/slot/task/state plus honest briefId/role/taskMode/reviewMode and usage when available; cancelled or failed dispatches must be marked abandoned/failed and late results cannot settle them (a retry needs a new childId); settled is terminal. Intermediate reviewMode=self|reuse requires dispatchReason and constraintBasis; the final close dispatch must be reviewMode=new.",
			"Record dispatch/cursor/checkpoint via workflow_apply op=run_plan_update (RUN-STATE is single-writer; never parallel-write shared files). When all criteria are covered, write RUN-REPORT.md via workflow_apply op=run_plan_update {report:{content,deliveryStatus:'awaiting_acceptance'}} and stop, reporting evidence/remaining gaps. Never write acceptance/close or start save-work automatically. If full orchestration/dispatch is unavailable, report gate/status and next step instead of pretending to run.",
		].join("\n");
	} else {
		taskRules = `Task: ${task}.`;
	}
	const lines = [taskRules, "", "Rules:", COMMON_RULES];
	if (text) lines.push("", `User context: ${text}`);
	return lines.join("\n");
}
