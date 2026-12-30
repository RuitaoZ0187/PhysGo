---
name: physgo-derivation
description: Thin derivation/physics work guidance for PhysGo projects. Use for derivation planning, physics briefs, symbolic/numeric checks, and derivation-phase review. Owns domain rigor only; workflow state/plan/save gates stay in workflow_read/workflow_apply.
---

# PhysGo derivation work (thin guidance)

This guidance is method-only: it remains usable on demand from an ordinary directory with no workflow tools by drafting with normal file tools only (never claim persisted state, approval, or acceptance). When a bound PhysGo project exposes `workflow_read`/`workflow_apply`, use them for the reads and writes described below and respect the operations available in the current host.

1. Read current state with `workflow_read` (`resume`, `phase`,
   `review_preflight`, `run_plan`); ask the user if the phase/plan/scope is
   ambiguous.
2. Draft derivation plans or `work/derivation/<NN-MM>-PHYSICS-BRIEF.md` with
   explicit assumptions, definitions, criterion-based checks, and falsifiable
   validation steps; show the draft and obtain explicit approval before writing
   files and syncing the plan.
3. Execute through the normal plan/run-plan flow; store durable state only via
   PhysGo owner ops (`workflow_apply`), never a parallel state file.
4. Choose checks proportional to the question (independent limiting cases,
   units, numerical sanity or counterexamples where they can change the
   judgment); simple symbol-formatting tasks do not need the full checklist,
   blind projection or proof modes. When main text, supplement and program
   output disagree on signs/normalization/version, record locators and check
   ratios/logarithms/code definitions before changing code. Report failures
   and unresolved assumptions plainly; never fabricate derivations or evidence.
5. Use `/wf-save-work` for save/close after substantive work and user
   confirmation; never write acceptance/attestation without genuine review.
