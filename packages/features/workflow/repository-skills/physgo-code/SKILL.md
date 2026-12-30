---
name: physgo-code
description: Thin code-plan/code-execution guidance for PhysGo projects. Use for code phase planning, CODE-PLAN work, implementation tasks, code review, and scoped git commits. Uses workflow_read/workflow_apply and normal file tools after approval; never invents parallel workflow state.
---

# PhysGo code work (thin guidance)

This guidance is method-only: it remains usable on demand from an ordinary directory with no workflow tools by drafting with normal file tools only (never claim persisted state, approval, or acceptance). When a bound PhysGo project exposes `workflow_read`/`workflow_apply`, use them for the reads and writes described below and respect the operations available in the current host.

1. Resolve phase/plan/scope with `workflow_read` (`resume`, `phase`,
   `review_preflight`, `run_plan`); ask the user when ambiguous.
2. Draft code plans (`work/CODE-PLAN.md` or phase PLAN) with concrete
   deliverables, test criteria, and risks; get explicit user approval before
   writing plan files and calling `phase_sync_plan`.
3. Execute with normal file/edit/bash tools under the project's permission
   rules; record run-plan dispatches/checkpoints through `workflow_apply`.
4. Before committing, run `workflow_read {op:"git_pre_check", files:[...]}`;
   after explicit approval call `workflow_apply {op:"git_commit", message, files}`
   with only the intended files. Never commit unrelated changes.
5. Code review/attestation is real semantic work; do not fabricate pass
   results. Save/close only through `/wf-save-work` or owner ops after user
   confirmation.
