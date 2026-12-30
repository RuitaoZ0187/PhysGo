---
name: physgo-run-plan
description: Thin guidance for executing a PhysGo run-plan loop using run_plan gate/init, managed brief issue/verify, bounded subagent dispatch, RUN-STATE updates, late-result isolation, RUN-REPORT, and stop at awaiting_acceptance. Use when the user asks to run or resume plan execution; never writes acceptance.
---

# PhysGo run-plan (thin guidance)

This guidance is method-only: it remains usable on demand from an ordinary directory with no workflow tools by drafting with normal file tools only (never claim persisted state, approval, or acceptance). When a bound PhysGo project exposes `workflow_read`/`workflow_apply`, use them for the reads and writes described below and respect the operations available in the current host.

The host skill is guidance only: the workflow engine is the sole owner/writer
of RUN-STATE and RUN-REPORT; every write goes through permission-gated
`workflow_apply`, and every read through `workflow_read`.

1. Resolve the target plan from PhysGo state/context and the user's message;
   if phase/plan/scope or budget is ambiguous, ask the user first.
2. Check mode and gate:
   - `workflow_read {op:"state"}` → `mode=free|standard`
   - `workflow_read {op:"run_plan", plan}` → `gate`, `planSection`,
     `specialist`, drift, runState.
   - `blocked`/drift: stop and report; never guess.
   - `needs_init`: explain, get explicit user confirmation, then call
     `workflow_apply {op:"run_plan_init", plan}` (permission ask, no `--force`).
3. Before dispatching, fix a budget (max concurrent/attempts/slots) from the
   plan/user and never exceed it. If `workflow.json` defines `runPlanBudget`
   (`maxRunning`/`maxDispatches`), the owner bridge enforces it and rejects
   violations with `run_plan_budget_exceeded` (zero write). One child task per
   criterion/step; use the existing subagent roles; respect role leaf/manual-gate
   rules.
4. Brief before spawn:
   - standard + specialist (`code|derivation|mixed`): issue a managed brief
     via `workflow_apply {op:"run_plan_brief", plan, purpose, role, taskMode,
     criterion?}`; use its `submission_text` unchanged.
   - free / `specialist.kind=none`: managed execute brief is forbidden; use a
     brief-less four-part brief, or a managed `purpose=evidence` brief only for
     read-only evidence work.
   - after the child returns, call `workflow_read {op:"verify_brief",
     briefId, purpose, role, taskMode, templateVersion, promptText}`; never
     substitute a different prompt; mismatch/expired/missing artifacts mean
     failure, never fabricate success.
5. Record progress only via `workflow_apply {op:"run_plan_update", plan,
   runPlanPatch}`:
   - dispatch entries need `childId/slot/task/state` plus honest `briefId`,
     `role`, `taskMode`, `reviewMode`, and `usage` when available;
   - use `running` → `settled` (success) / `failed` / `abandoned` (cancel) /
     `unknown`; never auto-retry a failed/unknown result; unknown requires
     host-confirmed reconcile (no ticket after restart only failed/abandoned;
     never settle or redispatch automatically);
   - late results are isolated: an `abandoned` or `failed` dispatch cannot be
     settled by a late result — start a new `childId` if a retry is approved;
     `settled` is terminal;
   - intermediate `reviewMode=self|reuse` requires `dispatchReason` and
     `constraintBasis`; the final close dispatch must be `reviewMode=new`;
   - checkpoints require `valid` boolean and real project file evidence
     (optional `#sha256=`), cannot be minted in the same update as conditions;
   - record `progressKey`/`advanced` honestly; three consecutive non-advancing
     attempts pause the branch and require verified new evidence to reset;
   - `rebind` requires the approved revision PLAN hash, keeps unaffected
     evidence/report/budget, stales affected conditions/evidence and in-flight
     dispatches, and does not reset budget;
   - shared `budgetId` + explicit `multiPlan` authorize parallel active plans;
     pause/resume never reset budgets.
6. When every criterion is covered by `delivery.conditions` (pass/fail/uncovered/
   waived, real verified project-file evidence, independent fresh reviewer
   per pass/waived, outcome never rewritten: negative/inconclusive preserved and
   inconclusive cannot pass), write the report through
   `workflow_apply {op:"run_plan_update", plan, runPlanPatch:{delivery:{...},
   report:{content, deliveryStatus:"awaiting_acceptance"}}}` and STOP there.
   Otherwise record partial/incomplete with explicit gaps. Report evidence,
   gaps, and the awaiting-acceptance state.
7. Never write phase acceptance, close, assessment, or state via run-plan
   ops; acceptance is a separate explicit user decision.
